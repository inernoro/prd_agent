import { execFile } from 'node:child_process';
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
export function matchesServingDeployment(branch: BranchEntry, run: DeploymentRun | undefined, version?: DeploymentVersion, repoPath?: string): boolean {
  if (!version?.id || !version.createdByRunId || !/^[a-f0-9]{40}$/i.test(version.commitSha) ||
      branch.status !== 'running' || branch.currentVersionId !== version.id ||
      branch.lastDeploymentRunId !== version.createdByRunId ||
      version.branchId !== branch.id || version.projectId !== branch.projectId) return false;
  if (run) {
    if (run.id !== version.createdByRunId || run.status !== 'running' || run.phase !== 'complete' ||
        !run.finishedAt || run.versionId !== version.id || run.commitSha !== version.commitSha ||
        run.branchId !== branch.id || run.projectId !== branch.projectId) return false;
  } else {
    // The current version outlives the project-wide run history. It can prove
    // what is served now, but never fill in missing events or override a run.
    if (branch.githubCommitSha !== version.commitSha ||
        (branch.ciTargetSha && branch.ciTargetSha !== version.commitSha) ||
        (branch.pinnedCommit && branch.pinnedCommit !== version.commitSha)) return false;
  }
  const ids = new Set(version.profiles.map(p => p.profileId));
  const services = branch.services ?? {};
  if (!ids.size || ids.size !== version.profiles.length || Object.keys(services).length !== ids.size) return false;
  let hasTarget = false;
  for (const profile of version.profiles) {
    const service = services[profile.profileId];
    if (service?.status !== 'running' || service.profileId !== profile.profileId ||
        profile.artifactKind !== 'prebuilt-image' || !profile.reusable ||
        service.deployedImage !== profile.artifactImage || !/@sha256:[a-f0-9]{64}$/i.test(profile.artifactImage)) return false;
    if (profile.artifactImage.split('@')[0].endsWith(`:sha-${version.commitSha}`)) hasTarget = true;
  }
  if (hasTarget) return true;
  // A merge may have the exact same tree as the parent used for every image.
  // A successful run alone is not proof. Never change the actual image SHA.
  const source = runningCommitSha(branch);
  return !!(repoPath && source && sameCommittedTree(repoPath, source, version.commitSha));
}

const trees = new Map<string, { equal: boolean; retryAt: number }>();
let comparisons = 0;

/** Reads on the badge path are synchronous. Check immutable Git objects in the
 * background, and keep an unverified state until both trees are available. */
function sameCommittedTree(root: string, source: string, target: string): boolean {
  const key = JSON.stringify([root, source, target]);
  const known = trees.get(key);
  if (known && known.retryAt > Date.now()) return known.equal;
  if (comparisons >= 2) return false;
  const row = { equal: false, retryAt: Infinity };
  trees.set(key, row);
  if (trees.size > 512) trees.delete(trees.keys().next().value!);
  comparisons++;
  execFile('git', ['--no-replace-objects', '-C', root, 'rev-parse', '--revs-only',
    source + '^{tree}', target + '^{tree}'], {
    timeout: 2500, maxBuffer: 2048, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  }, (error, result) => {
    comparisons--;
    const hashes = result.trim().split(/\s+/);
    if (error || hashes.length !== 2 || !hashes.every(h => /^[a-f0-9]{40}$/.test(h))) {
      row.retryAt = Date.now() + 60_000;
      return;
    }
    row.equal = hashes[0] === hashes[1];
  });
  return false;
}
