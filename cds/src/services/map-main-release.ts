import type { BranchEntry, ReleaseTarget, ScheduledJobTarget } from '../types.js';
import type { StateService } from './state.js';
import type { ReleaseGovernanceGit } from './release-governance-git.js';
import type { ProjectReleaseCIResult } from './project-release-ci.js';
import { releaseTargetConfigFingerprint } from './release-target-history.js';
import { resolveProjectScope, pathInScope } from './project-scope.js';
import { findSkipMarker } from './github-webhook-dispatcher.js';
import { preparePrebuiltImageClaim } from './prebuilt-image-claim.js';
import { runningCommitSha } from './running-version.js';
import { isSuccessfulReleaseRun } from './release-retention.js';

const repository = 'inernoro/prd_agent';
export const mapVersionUrl = 'https://map.ebcone.net/api/version';
const shaPattern = /^[a-f0-9]{40}$/;
type Action = Extract<ScheduledJobTarget, { type: 'release' }>;
export interface MapMainEvidence {
  git: Pick<ReleaseGovernanceGit, 'mainAdvance' | 'includes'>;
  version: (projectId: string, sha: string) => Promise<boolean>;
  workflow: (branch: BranchEntry, sha: string, workflow: string) => Promise<ProjectReleaseCIResult>;
  deployPreview: (branchId: string, sha: string) => Promise<void>;
}
type Result = { skip: string } | {
  branch: BranchEntry; sha: string; summary: string; assertDispatchAllowed: () => void;
};

export function isMapDestination(target: ReleaseTarget) {
  return target.environment === 'production' && target.isCanonical === true
    && target.projectIdentity?.repository === repository && target.ssh?.healthcheckUrl === mapVersionUrl;
}

/** 只有显式启用的单个定时动作才允许推进预览。预览和正式发布必须分两次观察。 */
export async function pendingMapRelease(
  state: StateService, evidence: MapMainEvidence, target: ReleaseTarget, action: Action,
  jobId: string | undefined, scheduled: boolean, busy: () => boolean,
): Promise<Result> {
  const { projectId, id: targetId } = target;
  const project = state.getProject(projectId);
  const branch = state.findBranchByProjectAndName(projectId, 'main');
  const baseline = state.getReleaseRuns({ targetId })[0];
  if (!isMapDestination(target) || !target.isEnabled || target.lifecycle === 'archived'
    || project?.gitDefaultBranch !== 'main' || project.githubRepoFullName !== repository
    || !project.githubInstallationId || !(project.githubEventPolicy?.push ?? project.githubAutoDeploy ?? true)
    || !branch || branch.archive || branch.projectId !== projectId || branch.branch !== 'main'
    || branch.githubRepoFullName !== repository || branch.githubInstallationId !== project.githubInstallationId
    || branch.pinnedCommit || branch.status !== 'running' || busy()) {
    return { skip: '正式目标、项目主线或预览暂不可用，未推进版本。' };
  }
  if (!baseline || !isSuccessfulReleaseRun(baseline) || baseline.rollbackOf || baseline.rollbackTargetReleaseId
    || baseline.projectId !== projectId || baseline.branchId !== branch.id || !shaPattern.test(baseline.commitSha)) {
    return { skip: '缺少可核对的主线成功回执，或最近一次发布失败、回滚或不在主线，需先核实正式环境。' };
  }
  const oldSha = branch.githubCommitSha;
  const oldRuntime = runningCommitSha(branch);
  const initialCI = branch.ciTargetSha;
  const initialTarget = releaseTargetConfigFingerprint(target);
  const scope = resolveProjectScope(state.getBuildProfilesForProject(projectId));
  if (!scope.length) return { skip: '未明确声明 MAP 构建范围，未自动发布。' };
  const live = () => {
    const current = state.getBranch(branch.id);
    const owner = state.getProject(projectId);
    const job = jobId && state.getScheduledJob(jobId);
    const actions = job && (job.actions?.length ? job.actions : [job.target]);
    const rule = actions && actions.length === 1 && actions[0];
    if (scheduled && (!job || !job.enabled || job.projectId !== projectId || job.schedule.type !== 'interval'
      || !rule || rule.type !== 'release' || rule.source.kind !== 'verified-map-main' || rule.targetId !== targetId
      || !!rule.requireApproval !== !!action.requireApproval || !!rule.dryRun !== !!action.dryRun
      || !!rule.rollbackOnFailure !== !!action.rollbackOnFailure)) return;
    if (!current || current.projectId !== projectId || current.branch !== 'main' || current.archive
      || current.status !== 'running' || current.pinnedCommit || current.githubCommitSha !== oldSha
      || current.ciTargetSha !== initialCI || runningCommitSha(current) !== oldRuntime
      || current.githubRepoFullName !== repository || current.githubInstallationId !== owner?.githubInstallationId
      || owner?.gitDefaultBranch !== 'main' || owner.githubRepoFullName !== repository
      || !(owner.githubEventPolicy?.push ?? owner.githubAutoDeploy ?? true)
      || releaseTargetConfigFingerprint(state.getReleaseTarget(targetId)) !== initialTarget
      || state.getReleaseRuns({ targetId })[0]?.releaseId !== baseline.releaseId
      || JSON.stringify(resolveProjectScope(state.getBuildProfilesForProject(projectId))) !== JSON.stringify(scope)) return;
    return current;
  };
  const { sha, paths, message } = await evidence.git.mainAdvance(projectId, baseline.commitSha);
  if (!shaPattern.test(sha) || findSkipMarker(message)) return { skip: '主线版本无效或提交要求跳过部署。' };
  if (sha === baseline.commitSha || !paths.some(path => pathInScope(scope, path))) {
    return { skip: '正式回执到当前主线没有尚未发布的 MAP 改动。' };
  }
  if (!oldSha || !shaPattern.test(oldSha) || !oldRuntime || !shaPattern.test(oldRuntime)
    || (initialCI && initialCI !== oldSha) || oldRuntime !== oldSha
    || (sha !== oldSha && !await evidence.git.includes(projectId, oldSha, sha))) {
    return { skip: '主线预览正在切换、缺少运行版本证据或与待发提交分叉。' };
  }
  const title = `MAP 正式版 ${baseline.commitSha} → main ${sha}`;
  const checks = await Promise.all(['ci.yml', 'branch-image.yml', 'web-latest-pages.yml']
    .map(file => evidence.workflow(branch, sha, file)));
  const summary = [title, ...checks.map(check => check.message)].join('\n');
  if (checks.some(check => !check.ok)) return { skip: summary + '\n等待同一主线提交的检查全部通过。' };
  if (!await evidence.version(projectId, baseline.commitSha)) return { skip: title + '，正式站实际版本与回执未能核对。' };
  // CI 和版本探测期间可能又有合并。重新读取远端，不能把旧回执借给最新提交。
  if ((await evidence.git.mainAdvance(projectId, baseline.commitSha)).sha !== sha || !live() || busy()) {
    return { skip: title + '，核对期间主线、规则或环境已变化，下次重新判断。' };
  }
  if (oldSha !== sha) {
    if (!scheduled || action.dryRun || action.requireApproval || target.governance?.required) {
      return { skip: summary + '\n预览尚未就绪，本次只核对，不推进预览或发布。' };
    }
    const imageRun = checks[1].runId;
    if (!Number.isSafeInteger(imageRun) || !imageRun || imageRun < 1) return { skip: '缺少有效的主线镜像回执。' };
    const claim = preparePrebuiltImageClaim(branch, state.getEffectiveProfilesForBranch(branch), {
      commitSha: sha, workflowRunUrl: `https://github.com/${repository}/actions/runs/${imageRun}`, nowIso: new Date().toISOString(),
    });
    if (!claim.ok) return { skip: claim.message };
    state.updateBranchGithubMeta(branch.id, claim.patch);
    state.save([{ kind: 'branches', id: branch.id }]);
    await evidence.deployPreview(branch.id, sha);
    return { skip: summary + '\n已请求更新主线预览，待下一轮核对实际运行版本。' };
  }
  if (branch.ciTargetSha !== sha || branch.ciImageStatus !== 'ready') return { skip: '等待主线镜像就绪。' };
  return {
    branch, sha, summary,
    assertDispatchAllowed() {
      const current = live();
      if (!scheduled || !current || current.ciImageStatus !== 'ready' || current.ciTargetSha !== sha) {
        throw new Error('主线预览、发布规则或正式版本已变化，本次不发布');
      }
    },
  };
}
