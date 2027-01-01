import type { BranchEntry, ReleaseRun, ReleaseTarget, ScheduledJobTarget } from '../types.js';
import type { StateService } from './state.js';
import type { ReleaseGovernanceGit } from './release-governance-git.js';
import type { ProjectReleaseCIResult } from './project-release-ci.js';
import { releaseTargetConfigFingerprint } from './release-target-history.js';
import { resolveProjectScope, pathInScope } from './project-scope.js';
import { analyzeChangeImpact } from './change-impact-analyzer.js';
import { findSkipMarker } from './github-webhook-dispatcher.js';
import { preparePrebuiltImageClaim } from './prebuilt-image-claim.js';
import { runningCommitSha } from './running-version.js';
import { parseDiskGuardShortfall } from './release-disk-guard.js';

const repository = 'inernoro/prd_agent';
const shaPattern = /^[a-f0-9]{40}$/;
type Action = Extract<ScheduledJobTarget, { type: 'release' }>;
export interface MapMainEvidence {
  git: Pick<ReleaseGovernanceGit, 'mainAdvance' | 'includes'>;
  version: (projectId: string, sha: string, endpoint: string) => Promise<boolean>;
  workflow: (branch: BranchEntry, sha: string, workflow: string) => Promise<ProjectReleaseCIResult>;
  deployPreview: (branchId: string, sha: string) => Promise<void>;
}
type Result = { skip: string } | {
  branch: BranchEntry; sha: string; summary: string; recoveryDiskMb?: number; assertDispatchAllowed: () => void;
};

export function needsMapMainCheck(target: ReleaseTarget, projectRepository?: string) {
  // 存量目标缺省视为生产，与 StateService 保持一致。身份或环境不全也必须进核对，不能退回普通定时发布。
  return (target.environment || 'production') === 'production'
    && (target.projectId === 'prd-agent' || target.projectIdentity?.repository === repository || projectRepository === repository);
}

/** 只读已登记的正式目标，不能用 CDS 通用连接的地址替代正式站。 */
function versionEndpoint(target: ReleaseTarget): string | undefined {
  if (target.type !== 'ssh' || !target.ssh?.healthcheckUrl) return;
  try {
    const url = new URL(target.ssh.healthcheckUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || url.href !== url.origin + '/api/version') return;
    return url.href;
  } catch { return; }
}

function previewBusy(state: StateService, branch: BranchEntry) {
  const run = branch.lastDeploymentRunId ? state.getDeploymentRun(branch.lastDeploymentRunId) : undefined;
  if (run && !['running', 'failed', 'cancelled'].includes(run.status)) return true;
  if (branch.lastDeployDispatchStatus === 'queued') return true;
  if (branch.lastDeployDispatchStatus === 'dispatching' || branch.lastDeployDispatchStatus === 'accepted') {
    // 派发请求到部署记录落库之间留出窗口，明确失败的记录允许下次核对时恢复。
    if (run?.status === 'failed' && run.commitSha === branch.lastDeployDispatchCommitSha
      && Date.parse(run.finishedAt || '') >= Date.parse(branch.lastDeployDispatchAt || '')) return false;
    return Date.now() - Date.parse(branch.lastDeployDispatchAt || '') < 90_000;
  }
  return false;
}

// 不略过未知失败。只识别项目发布脚本在 deploy 阶段明确拒绝的磁盘不足，
// 且中间每次尝试都必须指向同一份、已结束的主线成功回执。
function mainReceipts(state: StateService, target: ReleaseTarget, branch: BranchEntry) {
  const attempts: ReleaseRun[] = [];
  let recoveryDiskMb: number | undefined;
  const rows = state.getReleaseRuns({ targetId: target.id });
  for (const run of rows) {
    if (!run.releaseId || run.projectId !== target.projectId || run.targetId !== target.id
      || run.branchId !== branch.id || run.rollbackOf || run.rollbackTargetReleaseId
      || !shaPattern.test(run.commitSha)) return;
    if (run.status === 'success') {
      if (attempts.some(attempt => attempt.previousReleaseId !== run.releaseId
        || attempt.planId !== run.planId || attempt.commitSha === run.commitSha)) return;
      // StateService 返回可变对象。跨异步边界只保留值快照，派发前再从头核实。
      const history = [run, ...attempts.reverse()].map(row => ({
        id: row.releaseId, sha: row.commitSha, start: row.startedAt, end: row.finishedAt, plan: row.planId,
      }));
      return { baseline: history[0], failed: history.slice(1), recoveryDiskMb,
        fingerprint: JSON.stringify([history, recoveryDiskMb]) };
    }
    const prior = rows[attempts.length + 1];
    if (run.status !== 'failed' || !prior || !run.previousReleaseId || run.batchId || run.batchAttemptId
      || run.autoRestoreStartedAt || run.autoRestoredAt || run.failure?.phase !== 'deploy'
      || run.artifact.type !== 'branch-preview' || run.artifact.branchId !== branch.id
      || run.artifact.branchName !== 'main' || run.artifact.commitSha !== run.commitSha
      || !(Date.parse(run.finishedAt || '') >= Date.parse(run.startedAt))
      || !(Date.parse(run.startedAt) > Date.parse(prior.finishedAt || ''))) return;
    const guard = parseDiskGuardShortfall(run.logs.filter(entry => entry.phase === 'deploy'
      && entry.message.startsWith('ERROR: production release requires at least ')).map(entry => entry.message));
    if (!guard || guard.shortfallMb <= 0 || !Number.isSafeInteger(guard.requiredMb)) return;
    recoveryDiskMb ??= guard.requiredMb;
    attempts.push(run);
  }
}

/** 只有显式启用的单个定时动作才允许推进预览。预览和正式发布必须分两次观察。 */
export async function pendingMapRelease(
  state: StateService, evidence: MapMainEvidence, target: ReleaseTarget, action: Action,
  jobId: string | undefined, scheduled: boolean, busy: () => boolean,
): Promise<Result> {
  const { projectId, id: targetId } = target;
  const project = state.getProject(projectId);
  const branch = state.findBranchByProjectAndName(projectId, 'main');
  const endpoint = versionEndpoint(target);
  if (target.environment !== 'production' || !target.isCanonical || !target.isEnabled || target.lifecycle === 'archived'
    || target.projectIdentity?.repository !== repository || !endpoint
    || project?.gitDefaultBranch !== 'main' || project.githubRepoFullName !== repository
    || !project.githubInstallationId || !(project.githubEventPolicy?.push ?? project.githubAutoDeploy ?? true)
    || !branch || branch.archive || branch.projectId !== projectId || branch.branch !== 'main'
    || branch.githubRepoFullName !== repository || branch.githubInstallationId !== project.githubInstallationId
    || action.source.kind !== 'branch' || action.source.branchId !== branch.id || branch.pinnedCommit
    || !['running', 'error'].includes(branch.status) || previewBusy(state, branch) || busy()) {
    return { skip: '正式目标、项目主线或预览暂不可用，未推进版本。' };
  }
  const receipts = mainReceipts(state, target, branch);
  if (!receipts) {
    return { skip: '主线成功回执无法核实，或存在非磁盘拦截的失败、回滚或其他未核实操作，未推进版本。' };
  }
  const { baseline, failed } = receipts;
  const oldSha = branch.githubCommitSha;
  const oldRuntime = runningCommitSha(branch);
  const initialCI = branch.ciTargetSha;
  const initialTarget = releaseTargetConfigFingerprint(target, true);
  const initialStatus = branch.status;
  const initialImageStatus = branch.ciImageStatus;
  const initialDispatch = branch.lastDeployDispatchAt;
  const initialRun = branch.lastDeploymentRunId;
  const scope = resolveProjectScope(state.getBuildProfilesForProject(projectId));
  if (!scope.length) return { skip: '未明确声明 MAP 构建范围，未自动发布。' };
  const live = () => {
    const current = state.getBranch(branch.id);
    const owner = state.getProject(projectId);
    const job = jobId && state.getScheduledJob(jobId);
    const actions = job && (job.actions?.length ? job.actions : [job.target]);
    const rule = actions && actions.length === 1 && actions[0];
    if (scheduled && (!job || !job.enabled || job.projectId !== projectId || job.schedule.type !== 'interval'
      || !rule || rule.type !== 'release' || rule.source.kind !== 'branch' || rule.source.branchId !== branch.id || rule.targetId !== targetId
      || !!rule.requireApproval !== !!action.requireApproval || !!rule.dryRun !== !!action.dryRun
      || !!rule.rollbackOnFailure !== !!action.rollbackOnFailure)) return;
    const destination = state.getReleaseTarget(targetId);
    if (!destination?.isEnabled || destination.lifecycle === 'archived' || !destination.isCanonical
      || destination.environment !== 'production' || versionEndpoint(destination) !== endpoint
      || destination.projectId !== projectId || destination.projectIdentity?.repository !== repository
      || !current || current.projectId !== projectId || current.branch !== 'main' || current.archive
      || current.status !== initialStatus || current.ciImageStatus !== initialImageStatus || previewBusy(state, current)
      || current.lastDeployDispatchAt !== initialDispatch || current.lastDeploymentRunId !== initialRun
      || current.pinnedCommit || current.githubCommitSha !== oldSha
      || current.ciTargetSha !== initialCI || runningCommitSha(current) !== oldRuntime
      || current.githubRepoFullName !== repository || current.githubInstallationId !== owner?.githubInstallationId
      || owner?.gitDefaultBranch !== 'main' || owner.githubRepoFullName !== repository
      || !(owner.githubEventPolicy?.push ?? owner.githubAutoDeploy ?? true)
      || releaseTargetConfigFingerprint(destination, true) !== initialTarget
      || mainReceipts(state, destination, current)?.fingerprint !== receipts.fingerprint
      || JSON.stringify(resolveProjectScope(state.getBuildProfilesForProject(projectId))) !== JSON.stringify(scope)) return;
    return current;
  };
  const { sha, paths, message } = await evidence.git.mainAdvance(projectId, baseline.sha);
  if (!shaPattern.test(sha) || findSkipMarker(message)) return { skip: '主线版本无效或提交要求跳过部署。' };
  const relevant = paths.filter(path => pathInScope(scope, path));
  const impact = analyzeChangeImpact(relevant);
  if (sha === baseline.sha || !relevant.length || (!impact.needsRestart && !impact.hotReloadablePaths.length
    && impact.irrelevantPaths.length === relevant.length)) {
    return { skip: '正式回执到当前主线没有尚未发布的 MAP 改动。' };
  }
  let ancestor = baseline.sha;
  for (const attempt of failed) {
    if (attempt.sha === sha || !await evidence.git.includes(projectId, ancestor, attempt.sha)
      || !await evidence.git.includes(projectId, attempt.sha, sha)) {
      return { skip: '等待包含失败版本的新主线提交，不重发失败版本或跨分叉恢复。' };
    }
    ancestor = attempt.sha;
  }
  // 文档推送只前移展示版本，构建失败与派发拒收也会让几个指针不同。
  // 各版本分别核实继承关系，不能要求它们已经相等才能恢复预览。
  const previous = initialRun ? state.getDeploymentRun(initialRun) : undefined;
  const failedPreview = previous?.status === 'failed' && previous.projectId === projectId
    && previous.branchId === branch.id && !!previous.commitSha;
  if (!oldSha || ((!oldRuntime || initialStatus === 'error') && !failedPreview)
    || (previous?.status === 'cancelled' && previous.commitSha === sha)) {
    return { skip: '预览已取消或缺少运行与失败依据，未推进版本。' };
  }
  for (const ref of new Set([oldSha, initialCI, oldRuntime, failedPreview ? previous?.commitSha : undefined])) {
    if (ref && (!shaPattern.test(ref) || (ref !== sha && !await evidence.git.includes(projectId, ref, sha)))) {
      return { skip: '主线预览与待发提交分叉，未推进版本。' };
    }
  }
  const title = `MAP 正式版 ${baseline.sha} → main ${sha}` + (failed.length
    ? `\n磁盘拦截后从成功回执 ${baseline.id} 重新核对，保留失败记录 ${failed.map(row => row.id).join('、')}，发布前须重新确认磁盘余量。` : '');
  const checks = await Promise.all(['ci.yml', 'branch-image.yml', 'web-latest-pages.yml']
    .map(file => evidence.workflow(branch, sha, file)));
  const summary = [title, ...checks.map(check => check.message)].join('\n');
  if (checks.some(check => !check.ok)) return { skip: summary + '\n等待同一主线提交的检查全部通过。' };
  if (!live() || !await evidence.version(projectId, baseline.sha, endpoint)) return { skip: title + '，正式站实际版本与回执未能核对。' };
  // CI 和版本探测期间可能又有合并。重新读取远端，不能把旧回执借给最新提交。
  if ((await evidence.git.mainAdvance(projectId, baseline.sha)).sha !== sha || !live() || busy()) {
    return { skip: title + '，核对期间主线、规则或环境已变化，下次重新判断。' };
  }
  if (oldSha !== sha || oldRuntime !== sha || initialStatus !== 'running' || failedPreview
    || initialImageStatus !== 'ready' || initialCI !== sha) {
    if (!scheduled || action.dryRun) {
      return { skip: summary + '\n预览尚未就绪，本次只核对，不推进预览或发布。' };
    }
    const imageRun = checks[1].runId;
    if (!Number.isSafeInteger(imageRun) || !imageRun || imageRun < 1) return { skip: '缺少有效的主线镜像回执。' };
    const claim = preparePrebuiltImageClaim(branch, state.getEffectiveProfilesForBranch(branch), {
      commitSha: sha, workflowRunUrl: `https://github.com/${repository}/actions/runs/${imageRun}`, nowIso: new Date().toISOString(),
    });
    if (!claim.ok) return { skip: claim.message };
    // 只标记镜像回执，不改服务运行版本。拒收或后续部署失败均保留重试机会。
    if (!claim.noChange) state.updateBranchGithubMeta(branch.id, claim.patch);
    const requestedAt = new Date().toISOString();
    const mark = (status: 'dispatching' | 'accepted' | 'failed') => {
      const current = state.getBranch(branch.id);
      if (!current || current.githubCommitSha !== sha || (status !== 'dispatching'
        && (current.lastDeployDispatchAt !== requestedAt || current.lastDeployDispatchStatus !== 'dispatching'))) return;
      current.lastDeployDispatchCommitSha = sha;
      current.lastDeployDispatchAt = requestedAt;
      current.lastDeployDispatchStatus = status;
      current.lastDeployDispatchSource = 'system';
      state.save([{ kind: 'branches', id: branch.id }]);
    };
    mark('dispatching');
    try {
      await evidence.deployPreview(branch.id, sha);
      mark('accepted');
    } catch {
      mark('failed');
      throw new Error('主线预览更新请求未成功，下一轮将重新核实部署状态。');
    }
    return { skip: summary + '\n已请求更新主线预览，待下一轮核对实际运行版本。' };
  }
  if (Object.values(branch.services || {}).some(service => service.status !== 'running')) return { skip: '等待预览服务就绪。' };
  return {
    branch, sha, summary, recoveryDiskMb: receipts.recoveryDiskMb,
    assertDispatchAllowed() {
      const current = live();
      if (!scheduled || !current || Object.values(current.services || {}).some(service => service.status !== 'running') || current.ciImageStatus !== 'ready' || current.ciTargetSha !== sha) {
        throw new Error('主线预览、发布规则或正式版本已变化，本次不发布');
      }
    },
  };
}
