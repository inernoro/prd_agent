/** 列表与清理共用的候选条件。实际删除仍须由服务端核对权限、操作租约和容器。 */
interface RuntimeIdentity {
  containerName: string;
  hostPort: number;
  containerId?: string;
}

export interface CleanupService extends RuntimeIdentity {
  status: string;
  servingRuntime?: RuntimeIdentity;
  pendingRuntime?: RuntimeIdentity;
  retainedRuntimes?: readonly RuntimeIdentity[];
}

// 发布成功后服务会保留与自己相同的已确认入口，仍需正常对账。
// 不能用候选容器缺失来判定另一条已发布的入口已停机。
export function runtimeChanging(service: CleanupService): boolean {
  const current = service.servingRuntime;
  return !!service.pendingRuntime || !!current && (current.containerName !== service.containerName
    || current.hostPort !== service.hostPort || current.containerId !== service.containerId);
}

export function isDamagedCleanupCandidate(service: CleanupService): boolean {
  return !!service.containerName && ['idle', 'stopped', 'error'].includes(service.status)
    && !runtimeChanging(service) && !service.retainedRuntimes?.length
    && !(service.status === 'error' && service.servingRuntime);
}
