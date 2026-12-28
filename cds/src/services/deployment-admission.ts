import type { CoolingReport } from './scheduler.js';
import type { DeploymentFailure, ServiceRuntimeRef, ServiceState } from '../types.js';
import type { DeploymentPhase, DeploymentPhaseOwner } from './deployment-phase-budget.js';

export interface QueuedPhase extends DeploymentPhaseOwner {
  enqueuedAt: number;
  reason: 'memory-headroom' | 'pid-headroom' | 'cpu-startup-capacity' | 'build-capacity' | 'phase-capacity';
  memory?: {
    availableMB: number | null; requiredMB: number; headroomMB: number; reservedMB: number;
    requestedMB: number; deficitMB: number | null;
  };
}

const names: Record<DeploymentPhase, string> = {
  start: '启动', ready: '就绪探测', pull: '拉取', cleanup: '清理', terminal: '收尾',
};

function obstacle(item: QueuedPhase): [string, string, string] {
  const m = item.memory;
  if (item.reason === 'memory-headroom' && m) {
    if (m.availableMB === null) return ['memory_unknown', '启动内存采样不可用', '请运维检查主机和执行器采集，采样恢复后再部署'];
    return ['memory_timeout',
      `启动预算内可用 ${Math.floor(m.availableMB)} MB，需要 ${Math.ceil(m.requiredMB)} MB（申请 ${m.requestedMB}、安全余量 ${m.headroomMB}、其他预留 ${m.reservedMB} MB）`,
      '在运维查看启动队列和内存占用。容量恢复后再部署'];
  }
  if (item.reason === 'pid-headroom') return ['pid_timeout', '进程数预算不足或采样不可用', '检查主机进程数、预算和采集状态，恢复后再部署'];
  if (item.reason === 'cpu-startup-capacity') return ['cpu_timeout', '并发启动额度已满', '查看正在预热的服务和主机负载，待启动额度释放后再部署'];
  if (item.reason === 'build-capacity') return ['build_timeout', '尚未取得启动与编译联合额度', '查看编译队列和启动并发，待容量恢复后再部署'];
  return ['queue_timeout', '等待执行额度', '查看运维中的阶段队列和在途操作，待容量恢复后再部署'];
}

/** 只接受准入器生成的错误。末次观测不能证明整个排队期都在等待同一资源。 */
export class DeploymentPhaseTimeout extends Error {
  readonly failure: DeploymentFailure;

  constructor(phase: DeploymentPhase, item: QueuedPhase, at: number) {
    const [code, observed, suggestedAction] = obstacle(item);
    super(`部署阶段等待超时，${names[phase]}排队 ${Math.floor((at - item.enqueuedAt) / 1000)} 秒。末次检查显示${observed}。`);
    this.name = 'DeploymentPhaseTimeout';
    this.failure = {
      code: `cds.${phase}.${code}`, phase: `${phase}-admission`, serviceId: item.profileId,
      summary: this.message, owner: 'cds', retryable: true, suggestedAction, evidenceRefs: [],
    };
  }
}

/**
 * 每笔部署单独追踪准入超时。只沿本轮已经失败的依赖传播，保留根服务的证据。
 * 历史失败、外部基础设施与无关服务不参与。
 */
export class DeploymentAdmissionFailures {
  private readonly timeouts = new Map<string, DeploymentPhaseTimeout>();
  private readonly skipped = new Set<ServiceState>();

  record(profileId: string, error: unknown): void {
    if (error instanceof DeploymentPhaseTimeout) this.timeouts.set(profileId, error);
  }

  get(profileId: string) { return this.timeouts.get(profileId); }

  blockDependent(profile: { id: string; dependsOn?: readonly string[] }, service: ServiceState, infra: ReadonlySet<string>) {
    const dependency = profile.dependsOn?.find(id => !infra.has(id) && this.timeouts.has(id));
    if (!dependency) return;
    const timeout = this.timeouts.get(dependency)!;
    const blockedBy = timeout.failure.serviceId ?? dependency;
    this.timeouts.set(profile.id, timeout);
    this.skipped.add(service);
    const message = `依赖服务 ${dependency} 未就绪，${profile.id} 未启动。受阻服务 ${blockedBy}。${timeout.message}`;
    service.status = 'error';
    service.errorMessage = message;
    return { message, detail: { profileId: profile.id, dependency, blockedBy, code: timeout.failure.code } };
  }

  /** 其他服务仍需按预留身份解析同组网络。同组服务收尾后才归还本轮未使用的端口。 */
  releaseSkipped(allocated: ReadonlySet<ServiceRuntimeRef>): void {
    for (const service of this.skipped) {
      const pending = service.pendingRuntime;
      if (pending && allocated.has(pending) && !pending.creationIssued && !pending.containerId) service.pendingRuntime = undefined;
    }
  }
}

/** Read the live admission decision. A low host percentage does not mean a
 * queued service fits. Never combine one waiter's balance with another's cost. */
export function startupWarnings(queue: readonly QueuedPhase[], last?: CoolingReport, now = Date.now()) {
  const warnings: Array<{ level: 'warning'; code: string; message: string }> = [];
  const waits = queue.flatMap(item => item.reason === 'memory-headroom' && item.memory ? [item.memory] : []);
  const known = waits.filter(m => m.availableMB !== null && m.deficitMB !== null && m.deficitMB > 0);
  const cpu = queue.filter(item => item.reason === 'cpu-startup-capacity').length;
  if (known.length) {
    const m = known.reduce((best, next) => next.deficitMB! < best.deficitMB! ? next : best);
    const c = last?.candidates;
    const sameWait = last && queue.some(item => item.memory === m && item.enqueuedAt <= last.observedAt);
    const decision = last && sameWait && last.trigger === 'startup' && now >= last.observedAt && now - last.observedAt < 120_000 && c
      ? last.outcome === 'no-candidate'
        ? ` 最近一次调度没有符合条件的预览。保护 ${c.protected}，在途 ${c.busy}，未满 ${last.idleSeconds % 3600 === 0 ? last.idleSeconds / 3600 + ' 小时' : Math.ceil(last.idleSeconds / 60) + ' 分钟'} ${c.recent}，访问时间缺失 ${c.unobserved}，状态不明 ${c.unknown}。`
        : last.outcome === 'failed' ? ' 最近一次休眠未确认成功，请核对系统事件。' : ''
      : '';
    warnings.push({ level: 'warning', code: 'startup-memory',
      message: `${known.length} 个服务等启动内存。最接近启动的服务还差 ${Math.ceil(m.deficitMB!)} MB，预算可用 ${Math.floor(m.availableMB!)} MB，需要 ${Math.ceil(m.requiredMB)} MB（申请 ${m.requestedMB}、余量 ${m.headroomMB}、其他预留 ${m.reservedMB} MB）。${decision}` });
  }
  if (waits.length > known.length) warnings.push({ level: 'warning', code: 'startup-sample',
    message: `${waits.length - known.length} 个服务缺少启动内存采样，请检查主机和执行器采集。` });
  if (cpu) warnings.push({ level: 'warning', code: 'startup-cpu', message: `${cpu} 个服务正在等待 CPU 启动名额，请查看在途启动与负载。` });
  return warnings;
}
