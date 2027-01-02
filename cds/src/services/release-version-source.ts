/**
 * 「这个提交现在能不能发、从哪条分支发」的唯一判定。
 *
 * 发布执行默认按分支当前提交构建产物；要发别的版本只能走固定来源。固定来源不是随便填一个
 * 提交号：它必须在 CDS 上部署成功过、通过过验收，或者在本项目某个环境真的上过线。
 * 没有任何运行证据的提交一律不可发，并说清原因。
 */
import type { BranchEntry, CdsConfig, Project } from '../types.js';
import type { ReleaseBatchSource } from '../domain/release-batch.js';
import type { StateService } from './state.js';
import { buildPreviewUrlForProject } from './comment-template.js';
import { isSuccessfulReleaseRun } from './release-retention.js';

export type ReleasableVersion =
  | { ok: true; kind: 'tip'; branchId: string; branchName: string; previewUrl: string }
  | { ok: true; kind: 'pinned'; branchId: string; branchName: string; deploymentVersionId?: string; source: ReleaseBatchSource }
  | { ok: false; reason: string };

export type PreviewDomainConfig = Partial<Pick<CdsConfig, 'previewDomain' | 'rootDomains'>>;
const FULL_SHA = /^[0-9a-f]{40}$/i;
export const branchTip = (branch: Pick<BranchEntry, 'pinnedCommit' | 'githubCommitSha'>): string => branch.pinnedCommit || branch.githubCommitSha || '';

/** 分支预览地址：先用这条分支发布过的真实地址，没有再按 multi 模式推导；推不出就空着交给预检说明。 */
export function releasePreviewUrl(state: StateService, branch: BranchEntry, config: PreviewDomainConfig = {}): string {
  const known = state.getReleaseRuns({ branchId: branch.id }).map(run => run.artifact?.previewUrl || '').find(url => url.trim());
  if (known) return known;
  if (state.getPreviewModeFor(branch.projectId) !== 'multi') return '';
  const host = config.previewDomain || config.rootDomains?.[0];
  if (!host) return '';
  const project = branch.projectId ? state.getProject(branch.projectId) : undefined;
  return buildPreviewUrlForProject(host, branch.branch, project, branch.projectId).url || '';
}

/** 项目主干在 CDS 上的那个环境：发布的来源。没有部署过主干就是 undefined。 */
export function mainEnvironment(state: StateService, project: Project, config?: PreviewDomainConfig) {
  const name = project.gitDefaultBranch || 'main';
  const branch = state.getBranchesForProject(project.id).find(row => row.branch === name);
  if (!branch) return undefined;
  const commit = branchTip(branch);
  return {
    branchId: branch.id, status: branch.status, ...(FULL_SHA.test(commit) ? { commit } : {}),
    ...(branch.lastDeployAt ? { deployedAt: branch.lastDeployAt } : {}),
    previewUrl: releasePreviewUrl(state, branch, config) || undefined,
  };
}

export interface ReleaseVersionIndex { resolve(commitSha: string): ReleasableVersion }

/** 一次请求里要判断很多版本，先把分支、部署版本和成功发布各读一遍。 */
export function buildReleaseVersionIndex(state: StateService, projectId: string, config: PreviewDomainConfig = {}): ReleaseVersionIndex {
  const project = state.getProject(projectId);
  const branches = state.getBranchesForProject(projectId);
  const byId = new Map(branches.map(branch => [branch.id, branch]));
  const preferDefault = (a: { branch: string }, b: { branch: string }) =>
    Number(b.branch === project?.gitDefaultBranch) - Number(a.branch === project?.gitDefaultBranch);
  const deployed = state.getDeploymentVersions({ projectId }).filter(version => FULL_SHA.test(version.commitSha));
  const released = state.getReleaseRuns({ projectId }).filter(isSuccessfulReleaseRun);
  const pinned = (branch: BranchEntry | undefined, commitSha: string, branchId: string, branchName: string, deploymentVersionId?: string): ReleasableVersion => ({
    ok: true, kind: 'pinned', branchId, branchName, deploymentVersionId,
    source: { projectId, artifact: { type: 'branch-preview', commitSha, branchId, branchName, artifactPath: branch?.worktreePath, previewUrl: '' } },
  });
  return {
    resolve(commitSha) {
      if (!FULL_SHA.test(commitSha)) return { ok: false, reason: '需要完整的 40 位提交号' };
      const tips = branches.filter(branch => branchTip(branch) === commitSha).sort(preferDefault);
      const live = tips.find(branch => branch.status === 'running');
      if (live) return { ok: true, kind: 'tip', branchId: live.id, branchName: live.branch, previewUrl: releasePreviewUrl(state, live, config) };
      const version = deployed.filter(item => item.commitSha === commitSha && byId.has(item.branchId))
        .sort((a, b) => preferDefault(byId.get(a.branchId)!, byId.get(b.branchId)!))[0];
      if (version) { const branch = byId.get(version.branchId)!; return pinned(branch, commitSha, branch.id, branch.branch, version.id); }
      const run = released.find(item => item.commitSha === commitSha);
      if (run) return pinned(byId.get(run.branchId), commitSha, run.branchId, run.artifact.branchName || run.branchId);
      if (tips[0]) return { ok: false, reason: `${tips[0].branch} 的预览还没跑起来（${tips[0].status}），部署成功后才能发` };
      return { ok: false, reason: '这一版没有在 CDS 部署成功过，不能直接发' };
    },
  };
}
