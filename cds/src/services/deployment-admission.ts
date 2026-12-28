import type { DeploymentFailure } from '../types.js';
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
