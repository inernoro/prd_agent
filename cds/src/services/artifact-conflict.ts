import type { ArtifactAdmission } from './artifact-admission.js';
import type { ArtifactConflict } from '../shared/artifact-verification-metrics.js';
import type { DeploymentFailure } from '../types.js';

const MINUTE = 60_000;
const CONFLICT_LIMIT = 15 * MINUTE;
const DELAYS = [2 * MINUTE, 4 * MINUTE, 9 * MINUTE];
export const ARTIFACT_WAIT_LIMIT = 6 * 60 * MINUTE;
export const ARTIFACT_CONFLICT_FAILURE = 'deployment.artifact_conflict';

export function isArtifactConflict(result: ArtifactAdmission): boolean {
  return result.state === 'waiting' && (result.reason === 'revision-mismatch' || result.reason === 'platform-mismatch'
    || result.reason === 'verification-unavailable' && result.conflict?.kind === 'comparison-unavailable');
}

const explanations: Record<ArtifactConflict['kind'], [string, string]> = {
  'revision-missing': ['镜像未提供有效的完整提交标识', '请构建负责人补齐 OCI revision 标签并发布正确镜像。'],
  'revision-different': ['目标镜像的提交标识不符', '请构建负责人核对发布标签和 OCI revision，重新发布目标提交的镜像。'],
  'scope-missing': ['镜像提交不同，缺少有效的构建输入范围', '请项目管理员按 CI 配置核对构建范围，或发布目标提交的镜像。'],
  'inputs-different': ['候选镜像与目标提交的构建输入不同', '请核对该服务的构建结果与镜像标签，发布包含本次变更的镜像。'],
  'platform-different': ['镜像系统或架构与执行器不匹配', '请核对执行器平台和镜像发布架构，补齐匹配的平台产物。'],
  'comparison-unavailable': ['未能读取或比较构建输入，无法确认镜像等价', '请 CDS 运维核对执行器仓库的提交对象、访问权限和 Git 读取耗时。'],
};

export function explainArtifactConflict(reason: unknown, conflict?: ArtifactConflict) {
  const [title, action] = conflict ? explanations[conflict.kind] : reason === 'platform-mismatch'
    ? explanations['platform-different'] : ['未能确认镜像与提交一致', '请核对目标镜像的发布结果、提交标识和构建范围。'];
  const local = conflict?.candidate === 'pending-local';
  return {
    title, action: local ? '请 CDS 运维先核对未结拉取和仓库最新摘要。' + action : action,
    evidence: (local ? '未结拉取期间读到的本地候选未通过核验。' : '') + title +
      (conflict?.revision ? `（候选提交 ${conflict.revision.slice(0, 10)}）` : ''),
  };
}

/** The clock belongs to one accepted operation and blocking role, never a
 * global negative cache. A different generation has an independent budget.
 * No receipt or timer can change the admission result to ready. */
export function planArtifactConflict(previous: ArtifactAdmission, result: ArtifactAdmission, input: {
  now: number; deadline: number; building: boolean; receipt?: string; immutable: boolean;
}): { wait?: ArtifactAdmission['conflictWait']; wake?: string; failure?: Pick<DeploymentFailure, 'code' | 'summary' | 'suggestedAction' | 'owner' | 'evidenceRefs' | 'serviceId'> } {
  if (!isArtifactConflict(result)) return {};
  const { now, deadline, building, receipt, immutable } = input;
  const prior = previous.targetCommitSha === result.targetCommitSha && previous.executorId === result.executorId
    && previous.profileIds?.[0] === result.profileIds?.[0] ? previous.conflictWait : undefined;
  const since = prior?.since ?? now;
  const checks = (prior?.checks ?? 0) + 1;
  const until = Math.min(deadline, since + CONFLICT_LIMIT);
  const comparable = result.conflict && previous.conflict && result.conflict.kind === previous.conflict.kind
    && result.conflict.candidate === previous.conflict.candidate && result.conflict.revision === previous.conflict.revision
    && result.conflict.digest === previous.conflict.digest;
  const final = result.reason !== 'verification-unavailable' && (immutable || receipt && prior?.receipt === receipt && comparable);
  const wake = receipt && receipt !== prior?.receipt ? receipt : undefined;
  if (final || now >= deadline || (!building && !wake && now >= until)) {
    const message = explainArtifactConflict(result.reason, result.conflict);
    return { failure: { code: ARTIFACT_CONFLICT_FAILURE, owner: 'unknown', summary: `${message.evidence}，未切换服务`,
      suggestedAction: message.action + '修复后重新部署。', evidenceRefs: receipt ? [receipt] : [], serviceId: result.profileIds?.[0] } };
  }
  const delay = wake ? MINUTE : DELAYS[Math.min(checks - 1, DELAYS.length - 1)];
  // Keep the deadline on the same watchdog cadence. Adding the elapsed time
  // of a comparison to every due tick can cost a whole extra polling period.
  // A receipt gets its own wake. After a long pause never replay missed checks.
  const scheduled = !wake && prior && !prior.receipt && prior.nextAt <= now
    && prior.nextAt + delay >= now + MINUTE ? prior.nextAt + delay : now + delay;
  return { wait: { since, checks, nextAt: Math.min(scheduled, building || wake ? deadline : until),
    receipt: receipt || prior?.receipt }, wake };
}
