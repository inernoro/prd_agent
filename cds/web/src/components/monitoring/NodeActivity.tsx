import { formatRelativeTime } from './time';
import { Network } from 'lucide-react';
import { ErrorBlock, LoadingBlock, MetricTile } from '@/pages/cds-settings/components';
import type { ClusterStatus, ExecutorNode, ExecutorsResponse } from '@/pages/cds-settings/types';
import { useOpsRead } from './useMonitoringData';

interface MonitoringActivityLog {
  id: string; at: string; type: string; branchId?: string; branchName?: string; actor?: string;
  note?: string; resourceId?: string; resourceName?: string; result?: 'success' | 'failed' | 'pending';
}
function executorMemPercent(node: ExecutorNode): number {
  const total = node.capacity?.memoryMB || 0;
  if (total <= 0) return 0;
  return Math.round(((node.load?.memoryUsedMB || 0) / total) * 100);
}

const ACTIVITY_TYPE_LABELS: Record<string, string> = {
  deploy: '部署',
  'deploy-failed': '部署失败',
  pull: '拉取',
  stop: '停止',
  restart: '重启',
  crash: '崩溃',
  'colormark-on': '标记调试',
  'colormark-off': '取消标记',
  'ai-occupy': 'AI 接管',
  'ai-release': 'AI 释放',
  'branch-deleted': '删除分支',
  'branch-created': '创建分支',
  'branch-archived': '归档分支',
  'branch-restored': '恢复归档',
  'resource-created': '新建资源',
  'resource-deleted': '删除资源',
  'resource-restart': '重启资源',
  'resource-external-access': '外部访问',
  'resource-db-clone': '克隆库',
  'resource-backup': '备份',
  'resource-restore': '恢复',
  'resource-credentials-reset': '重置凭据',
  'resource-connection-inject': '注入连接',
  'resource-data-query': '数据查询',
  'deploy-loop-blocked': '空转熔断',
  'deploy-loop-warning': '空转告警',
};

function activityTypeLabel(type: string): string {
  return ACTIVITY_TYPE_LABELS[type] || type;
}


export default function NodeActivity({ tab, projectId, refresh }: { tab: string; projectId?: string; refresh: number }) {
  const showActivity = tab === 'activity' && !!projectId;
  const nodes = useOpsRead<ExecutorsResponse>(showActivity ? undefined : '/api/executors', refresh);
  const cluster = useOpsRead<ClusterStatus>(showActivity ? undefined : '/api/cluster/status', refresh, 60000);
  const recent = useOpsRead<{logs: MonitoringActivityLog[]}>(showActivity ?
    '/api/projects/'+encodeURIComponent(projectId)+'/activity-logs?limit=50' : undefined, refresh);
  const executors = nodes?.value?.executors ?? [];
  const issue = showActivity ? recent?.issue : nodes?.issue;
  const logs = recent?.value?.logs || [];
  return <div className="ops-secondary">
    <h2>{showActivity ? '本项目最近 50 条活动' : '执行器节点'}</h2>
    {issue && <ErrorBlock message={issue} />}
    {showActivity ? recent?.value ? logs.length ?
      <ul className="space-y-2">{logs.map(log => <ActivityRow key={log.id} log={log}/>)}</ul>
      : <p>本项目暂无活动记录。</p> : !issue && <LoadingBlock label="加载活动记录"/> :
      <>
        <p>{tab === 'activity' ? '进入项目即可查看部署、拉取和停止记录。' : ''}
          运行模式 {cluster?.value?.effectiveRole || cluster?.value?.mode || '—'} · 已登记 {nodes?.value ? executors.length : '—'} 个节点
          {cluster?.issue && ' · 集群状态暂不可用'}</p>
        {!nodes?.value && !issue && <LoadingBlock label="加载节点"/>}
        {nodes?.value && !executors.length && <p>暂无执行器节点</p>}
        <div className="grid gap-3 xl:grid-cols-2">
          {executors.map(node => <ExecutorRow key={node.id || node.host} node={node}/>)}
        </div>
        <p>节点上报的是每核负载比，最高显示 100%。主机 CPU 利用率见性能页。</p>
      </>}
  </div>;
}
function ExecutorRow({ node }: { node: ExecutorNode }): JSX.Element {
  const memPercent = executorMemPercent(node);
  const statusClass =
    node.status === 'online'
      ? 'border-ok/30 bg-ok-soft text-ok'
      : node.status === 'draining'
        ? 'border-warn/30 bg-warn-soft text-warn'
        : 'border-destructive/30 bg-destructive/10 text-destructive';
  return (
    <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-4">
      <div className="flex min-w-0 items-center gap-2">
        <Network className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm font-semibold">{node.id || '?'}</span>
        <span className={`rounded border px-1.5 py-0.5 text-xs ${statusClass}`}>
          {node.status || 'unknown'}
        </span>
      </div>
      <div className="mt-2 truncate text-xs text-muted-foreground">
        {node.host || 'local'}
        {node.port ? `:${node.port}` : ''} · {node.role || 'remote'} · 心跳 {formatRelativeTime(node.lastHeartbeat)}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <MetricTile label="分支" value={node.branchCount ?? node.branches?.length ?? 0} />
        <MetricTile label="容器" value={node.runningContainers ?? '-'} />
        <MetricTile label="负载比" value={node.load?.cpuPercent == null ? '—' : `${node.load.cpuPercent}%`} />
        <MetricTile label="内存" value={`${memPercent}%`} />
      </div>
    </div>
  );
}

function ActivityRow({ log }: { log: MonitoringActivityLog }): JSX.Element {
  const resultClass =
    log.result === 'failed'
      ? 'border-destructive/30 bg-destructive/10 text-destructive'
      : log.result === 'pending'
        ? 'border-warn/30 bg-warn-soft text-warn'
        : 'border-ok/30 bg-ok-soft text-ok';
  return (
    <li className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-xs text-foreground">
          {activityTypeLabel(log.type)}
        </span>
        {log.result ? (
          <span className={`rounded border px-1.5 py-0.5 text-xs ${resultClass}`}>
            {log.result === 'failed' ? '失败' : log.result === 'pending' ? '进行中' : '成功'}
          </span>
        ) : null}
        {log.branchName ? (
          <span className="text-xs font-medium text-foreground">{log.branchName}</span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">{formatRelativeTime(log.at)}</span>
      </div>
      {log.note ? (
        <p className="mt-1.5 break-words text-xs leading-5 text-muted-foreground">{log.note}</p>
      ) : null}
      <div className="mt-1.5 text-xs text-muted-foreground">
        {log.actor ? `${log.actor}` : ''}
        {log.resourceName ? ` · ${log.resourceName}` : ''}
      </div>
    </li>
  );
}

// 日志中心：权威系统事件日志（GET /api/server-events）——容器/ docker / 系统三类事件，
// 按严重级过滤。这是"权威可观测"的统一入口，比分散在各处的日志更可信。
