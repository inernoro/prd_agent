import type { BranchOperationCoordinator } from './branch-operation-coordinator.js';
import { scheduleArtifactRecheck } from './artifact-admission-wait.js';
import { diagnoseCiImage } from './ci-image-diagnosis.js';
import { resolveEffectiveProfile } from './container.js';
import { isSelfUpdateDraining } from './deploy-drain.js';
import { deploymentInputBranch } from './deployment-input.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import type { StateService } from './state.js';

type Waiter = ReturnType<BranchOperationCoordinator['getArtifactWaiters']>[number];
type Projects = Pick<StateService, 'getBranch' | 'getProject'>;

function receiptTarget(state: Projects, { pending, input }: Waiter) {
  const { request } = pending;
  const admission = input.artifactAdmission;
  const sha = admission?.targetCommitSha;
  if (request.trigger !== 'manual' || !request.commitPinned || !sha || !/^[a-f0-9]{40}$/.test(sha)
    || request.commitSha?.toLowerCase() !== sha || input.targetCommitSha?.toLowerCase() !== sha
    || admission?.state !== 'waiting' || admission.reason !== 'missing' || !admission.profileIds?.length) return;
  const branch = state.getBranch(pending.branchId);
  const projectId = request.projectId || 'default';
  const project = state.getProject(projectId);
  const repository = project?.githubRepoFullName?.toLowerCase();
  const installationId = project?.githubInstallationId;
  if (!branch || branch.archive || branch.id !== pending.branchId || !branch.branch
    || (branch.projectId || 'default') !== projectId || project?.id !== projectId
    || !repository || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository)
    || !installationId || !Number.isSafeInteger(installationId) || installationId < 1
    || (branch.githubRepoFullName && branch.githubRepoFullName.toLowerCase() !== repository)
    || (branch.githubInstallationId && branch.githubInstallationId !== installationId)) return;
  const captured = deploymentInputBranch(input, branch);
  for (const raw of input.profiles) {
    if ((request.profileId && request.profileId !== raw.id) || !admission.profileIds.includes(raw.id)) continue;
    const profile = resolveEffectiveProfile(raw, captured);
    const image = profile.dockerImage?.trim();
    if (!profile.prebuiltImage || profile.localArtifact || profile.managedBuild
      || !image?.startsWith(`ghcr.io/${repository}/`) || !image.endsWith(`:sha-${sha}`)) continue;
    const cds = repository === 'inernoro/prd_agent' && ['cds-preview', 'cds-dist', 'cds-runtime']
      .some(component => image === `ghcr.io/${repository}/${component}:sha-${sha}`);
    return { repository, branch: branch.branch, branchId: branch.id, projectId, installationId, profileId: raw.id, image, targetSha: sha,
      receiptWorkflow: cds ? 'cds-prebuilt.yml' as const : 'branch-image.yml' as const };
  }
}

/** 由主控每 15 秒调用。仅查等待手工部署的 GitHub 回执，不持有部署租约、不直接派发或拉取。 */
export function createArtifactReceiptCheck(deps: {
  coordinator: BranchOperationCoordinator;
  state: Projects;
  getInstallationToken: (id: number) => Promise<string>;
  audit: ServerEventLogSink;
  fetchImpl?: typeof fetch;
}): () => Promise<void> {
  const { coordinator, state } = deps;
  let running = false, cursor = 0;
  return async () => {
    if (running || isSelfUpdateDraining(Date.now())) return;
    running = true;
    try {
      const items = coordinator.getArtifactWaiters(6, cursor);
      cursor += items.length;
      await Promise.allSettled(items.map(async item => {
        const target = receiptTarget(state, item);
        if (!target) return;
        const { pending } = item;
        const keys = new Set([JSON.stringify([pending.operationId, pending.generation])]);
        const current = () => {
          if (isSelfUpdateDraining(Date.now()) || !coordinator.isArtifactWaiterCurrent(pending)) return false;
          const [next] = coordinator.getArtifactWaiters(1, 0, { keys });
          return !!next && JSON.stringify(receiptTarget(state, next)) === JSON.stringify(target);
        };
        const { installationId, profileId: _profileId, image: _image, ...query } = target;
        const diagnosis = await diagnoseCiImage({ ...query, waitedMs: 0, timeoutMs: 8_000,
          audit: deps.audit, fetchImpl: deps.fetchImpl, authorization: async () => {
            const token = await deps.getInstallationToken(installationId);
            if (!token || !current()) throw new Error('artifact-receipt-unavailable');
            return `Bearer ${token}`;
          } });
        if (diagnosis.ciDiagnosis?.code !== 'result_unsynced' || diagnosis.ciDiagnosis.targetSha !== target.targetSha
          || diagnosis.ciWorkflowConclusion !== 'success' || !diagnosis.ciWorkflowRunUrl || !current()) return;
        // 与签名回执共用运行 URL 和代次去重。只有原准入完整复核通过才可领取。
        scheduleArtifactRecheck(coordinator, pending, diagnosis.ciWorkflowRunUrl);
      }));
    } finally { running = false; }
  };
}
