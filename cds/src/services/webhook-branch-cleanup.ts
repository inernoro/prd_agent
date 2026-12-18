import { createHash } from 'node:crypto';
import type { BranchEntry, Project } from '../types.js';
import { isTrunkBranch } from './branch-protection.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import type { StateService } from './state.js';

interface Cause {
  webhookEvent: string;
  deliveryId?: string;
  dispatchAction: string;
  dispatchReason?: string;
}

interface Cleanup {
  revision: string;
  stop: Cause;
  remove?: Cause;
}

/** 停止会修改运行状态。只绑定资源身份和后续推送、部署意图，不能绑定可变的运行状态。 */
export function webhookCleanupRevision(entry: BranchEntry, project: Project): string {
  return createHash('sha256').update(JSON.stringify([
    entry.projectId, entry.id, entry.createdAt, entry.branch, entry.executorId, project.githubRepoFullName,
    entry.githubCommitSha, entry.lastPushAt, entry.lastDeployDispatchAt, entry.lastDeploymentRunId,
    entry.githubPrNumber, entry.pinnedCommit,
  ])).digest('hex');
}

export function canFinishWebhookDelete(entry: BranchEntry, project: Project | undefined, revision: string): boolean {
  return Boolean(project && !project.paused && project.githubEventPolicy?.delete !== false
    && entry.status === 'idle' && !entry.archive && !entry.deleting && !isTrunkBranch(entry, project)
    && webhookCleanupRevision(entry, project) === revision);
}

/** 关 PR 和删远端分支可能先后到达。每个分支独立合并，在实际停止回执之后才能删除。 */
export function createWebhookBranchCleanup(
  state: Pick<StateService, 'getBranch' | 'getProject'>,
  events: ServerEventLogSink | null | undefined,
  stop: (id: string) => Promise<void>,
  remove: (id: string, revision: string) => Promise<void>,
) {
  const pending = new WeakMap<BranchEntry, Cleanup>();
  const stopped = new WeakMap<BranchEntry, { revision: string; at: string }>();

  function record(entry: BranchEntry, cause: Cause, action: string, message: string, failed = false) {
    events?.record({
      category: 'container', severity: failed ? 'error' : 'warn', source: 'github-webhook',
      action: 'github.webhook.' + action, message, branchId: entry.id, projectId: entry.projectId,
      details: { ...cause },
      ...(failed ? { error: { message } } : {}),
    });
    if (failed) console.warn('[webhook]', action, entry.id, message);
  }

  async function run(entry: BranchEntry, job: Cleanup) {
    const { id } = entry;
    const receipt = stopped.get(entry);
    const reuse = receipt && receipt.revision === job.revision && receipt.at === entry.lastStoppedAt && entry.status === 'idle';
    if (!reuse) {
      record(entry, job.stop, 'stop-dispatch.requested', '派发分支停止请求');
      try {
        await stop(id);
      } catch (err) {
        record(entry, job.stop, 'stop-dispatch.failed', (err as Error).message, true);
        if (job.remove) record(entry, job.remove, 'branch-delete.failed', '停止未获确认，未发起删除。请检查服务状态后重试清理。', true);
        return;
      }
      if (entry.status === 'idle' && entry.lastStoppedAt) {
        stopped.set(entry, { revision: job.revision, at: entry.lastStoppedAt });
      }
    } else {
      record(entry, job.stop, 'stop-dispatch.reused', '该版本已确认停止，复用停止回执');
    }
    if (!job.remove) return;
    if (state.getBranch(id) !== entry || !canFinishWebhookDelete(entry, state.getProject(entry.projectId), job.revision)) {
      record(entry, job.remove, 'branch-delete.skipped', '停止期间分支版本或项目策略已变化，放弃旧删除请求');
      return;
    }
    try {
      await remove(id, job.revision);
      record(entry, job.remove, 'branch-delete.completed', '已确认分支删除完成');
    } catch (err) {
      record(entry, job.remove, 'branch-delete.failed', (err as Error).message, true);
    }
  }

  return (id: string, cause: Cause, deleteAfterStop: boolean) => {
    const entry = state.getBranch(id);
    if (!entry) return;
    const project = state.getProject(entry.projectId);
    if (!project || project.paused || entry.archive) return;
    const revision = webhookCleanupRevision(entry, project);
    const current = pending.get(entry);
    if (current && current.revision !== revision) {
      record(entry, cause, 'cleanup.skipped', '上一版本的清理仍在执行，未合并不同版本的请求。请核对分支后重试。', true);
      return;
    }
    const job = current || { revision, stop: cause };
    if (deleteAfterStop && !job.remove) {
      job.remove = cause;
      record(entry, cause, 'branch-delete.scheduled', '已登记清理请求，等待分支停止确认');
    }
    if (current) {
      record(entry, cause, 'cleanup.joined', '已合并到同一分支正在执行的清理');
      return;
    }
    pending.set(entry, job);
    void run(entry, job)
      .catch(err => console.warn('[webhook] 分支清理异常', id, (err as Error).message))
      .finally(() => pending.delete(entry));
  };
}
