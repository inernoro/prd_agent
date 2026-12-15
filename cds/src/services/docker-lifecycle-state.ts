import type { BranchEntry } from '../types.js';
import type { StateSaveHint } from '../infra/state-store/backing-store.js';
import type { StateService } from './state.js';
import { classifyDockerLifecycleEvent, type DockerLifecycleEventForClassification } from './docker-lifecycle-classifier.js';

function allBranchServicesInactive(branch: { services?: Record<string, { status?: string }> }): boolean {
  return Object.values(branch.services || {}).every((item) =>
    item.status !== 'running' &&
    item.status !== 'starting' &&
    item.status !== 'building' &&
    item.status !== 'restarting'
  );
}

export function applyDockerStop(stateService: StateService, event: DockerLifecycleEventForClassification & {
  branchId?: string; profileId?: string;
}) {
  const action = String(event.action || '').toLowerCase();
  if (!['die', 'kill', 'destroy', 'oom'].includes(action)) return;
  if (!event.branchId || !event.profileId || !event.containerName) return;
  const branch = stateService.getBranch(event.branchId);
  const svc = branch?.services?.[event.profileId];
  if (!branch || !svc || svc.containerName !== event.containerName) return;
  const previousStatus = svc.status;
  if (!['running', 'starting', 'building', 'restarting'].includes(String(previousStatus || ''))) return;

  // 分支名只有 state 这边有（docker label 只带 cds.branch.id），传进去让停止原因
  // 能说「分支 xxx」而不是一串容器名 —— 外因要说给人听（external-cause-first）。
  const classified = classifyDockerLifecycleEvent({ ...event, branchName: branch.branch });
  svc.status = classified.nextServiceStatus;
  svc.errorMessage = classified.reason;
  if (allBranchServicesInactive(branch)) {
    branch.status = classified.nextBranchStatus;
    branch.errorMessage = classified.nextBranchStatus === 'error' ? classified.reason : undefined;
  }
  branch.lastStoppedAt = new Date().toISOString();
  branch.lastStopReason = classified.reason;
  branch.lastStopSource = classified.source;
  if (classified.unexpected) {
    stateService.incrementBranchStat(branch.id, 'stopCount');
  }
  try {
    stateService.appendActivityLog(branch.projectId, {
      type: classified.unexpected ? 'crash' : 'stop',
      branchId: branch.id,
      branchName: branch.branch,
      actor: 'docker-events',
      note: classified.reason,
    });
  } catch { /* activity log is best-effort */ }
  saveBranchStop(stateService, branch, 'docker-event');
  return { branch, svc, previousStatus, classified, action };
}

export function saveBranchStop(state: StateService, branch: BranchEntry, source: 'docker-event' | 'scheduler') {
  const hints: StateSaveHint[] = [
    { kind: 'branches', id: branch.id },
    { kind: 'projects', id: branch.projectId },
    { kind: 'activityLogs' },
  ];
  // Scheduler cooling also archives container logs. Those live in the global
  // document. The Docker monitor only sets status, counters and stop reasons.
  if (source === 'scheduler') hints.push({ kind: 'global' });
  state.save(hints);
}
