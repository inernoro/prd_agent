import { useEffect, useRef, useState } from 'react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { useRetentionInspection } from './useRetentionInspection';
import { apiRequest } from '@/lib/api';

type Report = { scanStatus: string; catalogError?: string; canExecute?: boolean; counts?: Record<string, number | null>; tasks?: Array<{ id: string; owner: string; workspace: string; state: string }>; held?: Array<{ taskId: string; reason: string }>; pendingReasons?: Array<{ taskId: string; reason: string }>; unknown?: Array<{ identity: string; reason: string }>; filesystems?: Array<{ path: string; netAvailableBytesDelta: number | null }> };
type DataCase = { id: string; projectId: string; dataIdentity: string; status: string; note?: string };
const label: Record<string,string> = { 'active-lease':'任务租约有效', 'eligible-expired-owned-ephemeral-task':'租约结束且有完整出生清单，可对账退役', 'legacy-acceptance-resource-needs-manifest-adoption':'历史资源缺少完整清单，等待归属核查', 'foreign-instance':'其他实例，保留', 'workspace-replaced':'目录身份变化，保留', 'host-process-still-uses-workspace':'仍有进程使用，保留', 'volume-still-referenced':'运行或停止容器仍引用数据卷，保留', 'needs-owner':'待确认归属', protected:'受保护', 'backup-required':'测试数据待备份与退役审查' };
export function AcceptanceRetentionPanel() {
  const { execution, busy, canExecute, mayManageData, report, error, execute, refresh, cancel, canStop, reload,
    seconds, stateOnly, history, loading, scanning } = useRetentionInspection<Report>('/api/janitor/tasks');
  const [cases, setCases] = useState<DataCase[]>([]);
  const [caseError, setCaseError] = useState('');
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  async function recordDataDisposition(id: string, data: FormData) {
    if (submitting.current || busy || !mayManageData) return;
    submitting.current = true;
    setSaving(true);
    try {
      await apiRequest(`/api/janitor/tasks/data-cases/${encodeURIComponent(id)}/confirm`, {
        method: 'POST', retryTransient: false, body: { disposition: data.get('disposition'), note: data.get('note') },
      });
      setCases([]);
      setRevision(value => value + 1);
      void reload();
    } catch (err) {
      setCaseError(err instanceof Error ? err.message : '登记结果未确认，请重读历史数据。');
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ cases: DataCase[] }>('/api/janitor/tasks/data-cases', { signal: controller.signal })
      .then(({ cases }) => {
        if (controller.signal.aborted) return;
        setCases(cases);
        setCaseError('');
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setCases([]);
          setCaseError(err instanceof Error ? err.message : '历史数据归属暂未读到。');
        }
      });
    return () => controller.abort();
  }, [revision]);
  return <section className="space-y-3 rounded-lg border border-border-default p-4" data-testid="acceptance-retention-panel">
    <h3 className="font-medium">验收资源退役与历史数据处置</h3>
    <p className="text-sm text-text-secondary">新任务在创建前登记临时数据、容器、卷与启动器，租约结束后由独立回收器对账。历史数据库保留，需先确认归属、备份和恢复方案。</p>
    {error && <Button size="sm" variant="outline" disabled={loading} onClick={() => void reload()}>重新读取执行状态</Button>}
    {loading ? <ContentLoading label="正在读取上次执行状态" variant="inline" /> : null}
    {stateOnly && <p className="text-sm text-text-secondary">{history
      ? '上次执行记录可能只保留了部分明细，重新预览后才能回收。'
      : '打开本页不会扫描宿主。点击预览可核对最新资源与引用。'}</p>}
    <div className="flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" disabled={busy || saving} onClick={()=>void refresh()}>预览资源与保护原因</Button><Button variant="outline" size="sm" disabled={saving||busy||!canExecute||!report||Boolean(report.catalogError)||execution?.status==='running'} onClick={()=>void execute()}>执行受控批次</Button>{execution?.status==='running'&&<Button variant="outline" size="sm" disabled={!canStop} onClick={()=>void cancel()}>停止后续处理</Button>}{scanning&&<span role="status" className="text-sm">正在核对资源与最新引用 · {seconds} 秒</span>}</div>
    {report?.catalogError&&<p role="status" className="text-sm text-text-secondary">{report.catalogError==='catalog-uninitialized'?'资源清单尚未初始化或已缺失':'资源与引用查询未完成'}；占用与归属未知，保持保留，不能执行回收。</p>}
    {(error||execution?.error)&&<p role="alert" className="text-sm text-bad">{error||execution?.error}；未知对象保持保留。</p>}
    {report&&<><p className="text-sm">扫描：{report.scanStatus==='complete'?'完整':'部分结果，不能判断零占用'}；{Object.entries(report.counts||{}).map(([key,value])=>`${({tasks:'任务',removed:'回收对象',held:'保留',failed:'失败',pending:'待处理',unknown:'未知'} as Record<string,string>)[key]||key} ${value??'未知'}`).join(' · ')}</p>
      <div className="max-h-64 overflow-auto text-sm">{[...(report.held||[]),...(report.pendingReasons||[])].map((row,i)=><p key={`${row.taskId}-${i}`} className="break-all">{row.taskId}：{label[row.reason]||row.reason}</p>)}{(report.unknown||[]).map((row,i)=><p key={`${row.identity}-${i}`} className="break-all">{row.identity}：{label[row.reason]||row.reason}</p>)}</div>
      {report.filesystems?.map(row=><p key={row.path} className="break-all text-sm">{row.path} 实测净可用空间变化：{row.netAvailableBytesDelta===null?'未知':`${row.netAvailableBytesDelta} 字节`}（并发写入也会影响此值）</p>)}</>}
    {caseError && <p role="alert" className="text-sm text-bad">{caseError}
      <Button size="sm" variant="outline" onClick={() => setRevision(x => x + 1)}>重读历史数据</Button>
    </p>}
    <div className="space-y-2 text-sm">{cases.map(row=><div key={row.id} className="rounded border border-border-default p-2"><p className="break-all">{row.projectId} / {row.dataIdentity}</p><p>{label[row.status]||row.status}{row.note?`：${row.note}`:''}</p>{mayManageData&&<form className="flex flex-wrap gap-2" onSubmit={event=>{event.preventDefault();void recordDataDisposition(row.id, new FormData(event.currentTarget));}}><select name="disposition" aria-label="数据用途" className="rounded border bg-transparent"><option value="unknown">归属未确认</option><option value="business-data">业务数据</option><option value="ephemeral-test">可退役测试数据</option></select><input name="note" aria-label="归属与处置说明" placeholder="填写归属及待完成的备份、恢复验证" required maxLength={2000} className="min-w-48 flex-1 rounded border bg-transparent px-2"/><Button disabled={busy || saving} type="submit" variant="outline" size="sm">登记处置，不删除数据</Button></form>}</div>)}</div>
  </section>;
}
