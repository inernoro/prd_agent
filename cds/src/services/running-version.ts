import type { BranchEntry, DeploymentRun, DeploymentVersion } from '../types.js';

/** 只认服务实际运行的提交镜像，分支版本不能证明每个服务都已重启。 */
export function runningCommitSha(branch: BranchEntry, _version?: DeploymentVersion, profileId?: string): string | undefined {
  const services = Object.values(branch.services || {}).filter(s => s.status === 'running' && (!profileId || s.profileId === profileId));
  if (!services.length) return undefined;
  const commits = services.map(service => {
    // managed-project 的 sha 标签是配置指纹，不是 Git 提交。
    if (service.deployedImage?.startsWith('cds-managed/')) return undefined;
    const imageSha = service.deployedImage?.match(/:sha-([a-f0-9]{40})(?:@sha256:[a-f0-9]+)?$/i)?.[1];
    return imageSha?.toLowerCase();
  });
  return commits.every(sha => sha && sha === commits[0]) ? commits[0] : undefined;
}

/** Git-source and immutable-image runtimes, with every serving profile agreeing. */
export function confirmedRunningRevisionSha(branch: BranchEntry): string | undefined {
  const running = Object.values(branch.services || {}).filter(service => service.status === 'running');
  const revisions = running.map(service => service.deployedImage?.startsWith('cds-managed/') ? undefined
    : runningCommitSha(branch, undefined, service.profileId) || service.sourceCommitSha);
  return revisions.length && revisions.every(sha => sha && /^[a-f0-9]{40}$/i.test(sha) && sha === revisions[0]) ? revisions[0] : undefined;
}

export function branchVersionFacts(branch: BranchEntry, version?: DeploymentVersion) {
  return {
    runningCommitSha: runningCommitSha(branch, version) ?? null,
    targetCommitSha: branch.ciTargetSha || branch.githubCommitSha || null,
  };
}

/** A successful incremental deployment can reuse unchanged images. Verify the
 * entire recorded image set without attributing its commit to every service. */
export function matchesServingDeployment(branch: BranchEntry, run: DeploymentRun, version?: DeploymentVersion): boolean {
  if (!version || branch.status !== 'running' || run.status !== 'running' || run.phase !== 'complete' ||
      !run.finishedAt || !run.commitSha || !/^[a-f0-9]{40}$/i.test(run.commitSha) ||
      branch.lastDeploymentRunId !== run.id || branch.currentVersionId !== version.id ||
      run.versionId !== version.id || version.createdByRunId !== run.id || version.commitSha !== run.commitSha ||
      version.branchId !== branch.id || run.branchId !== branch.id ||
      version.projectId !== branch.projectId || run.projectId !== branch.projectId) return false;
  const ids = new Set(version.profiles.map(p => p.profileId));
  const services = branch.services ?? {};
  if (!ids.size || ids.size !== version.profiles.length || Object.keys(services).length !== ids.size) return false;
  let hasTarget = false;
  for (const profile of version.profiles) {
    const service = services[profile.profileId];
    if (service?.status !== 'running' || service.profileId !== profile.profileId ||
        profile.artifactKind !== 'prebuilt-image' || !profile.reusable ||
        service.deployedImage !== profile.artifactImage || !/@sha256:[a-f0-9]{64}$/i.test(profile.artifactImage)) return false;
    if (profile.artifactImage.split('@')[0].endsWith(`:sha-${run.commitSha}`)) hasTarget = true;
  }
  return hasTarget;
}
