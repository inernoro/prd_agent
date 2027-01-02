/**
 * 全部项目的「main → 正式环境」：每个项目一行，只回答两件事——main 现在跑着哪一版、正式环境是哪一版。
 *
 * 结论（该发、在发、失败、还没接上）在这里得出，页面只展示。算不出先后就说算不出，不拿「已是最新」顶替。
 */
import type { Project, ReleaseRun, ReleaseTarget } from '../types.js';
import { isReleaseOrderEnded, releaseActorName, releaseOrderItems } from '../domain/release-order.js';
import type { StateService } from './state.js';
import { releaseFailureFacts, type ReleaseHubDeps } from './release-hub.js';
import { isReleaseApplicant } from './release-governance.js';
import { readReleaseHealthSnapshot } from './release-health-snapshot.js';
import { normalizeReleaseEnvironment } from './release-environment.js';
import { isReleaseRunInFlight, isReleaseRunTerminal, isSuccessfulReleaseRun } from './release-retention.js';
import { buildReleaseVersionIndex, mainEnvironment } from './release-version-source.js';

const PARALLEL = 6;
const RECENT = 5;

/** 自己的正式环境：优先主生产环境；客户环境不算。 */
export function ownProduction(targets: ReleaseTarget[], isCustomer: (id: string) => boolean): ReleaseTarget | undefined {
  const own = targets.filter(target => target.lifecycle !== 'archived' && target.isEnabled
    && normalizeReleaseEnvironment(target.environment) === 'production' && !isCustomer(target.id));
  return own.find(target => target.isCanonical) || own[0];
}

export type OverviewState = 'failed' | 'down' | 'approval' | 'running' | 'behind' | 'first' | 'differs' | 'current' | 'no-main' | 'unconnected';
const RANK: OverviewState[] = ['failed', 'down', 'approval', 'running', 'behind', 'first', 'differs', 'current', 'no-main', 'unconnected'];

async function projectRow(deps: ReleaseHubDeps, project: Project, actor: string) {
  const { state } = deps;
  const main = mainEnvironment(state, project, deps.previewConfig);
  const targets = state.getReleaseTargets(project.id).filter(target => target.lifecycle !== 'archived' && target.isEnabled);
  const target = ownProduction(targets, id => deps.orders.store.environment(id)?.audience === 'customer');
  const runs = target ? state.getReleaseRuns({ targetId: target.id }) : [];
  const live = runs.find(isSuccessfulReleaseRun);
  const rail = await deps.rail.read({ projectId: project.id, branch: project.gitDefaultBranch || 'main', headSha: main?.commit,
    targets: target ? [{ targetId: target.id, commitSha: live?.commitSha || '' }] : [] });
  const describe = (sha: string | undefined) => sha ? {
    sha, short: sha.slice(0, 7), subject: rail.rail.nodes.find(node => node.sha === sha)?.subject || deps.clock.getMeta(project.id, sha)?.subject || '',
  } : undefined;
  const releasable = main?.commit ? buildReleaseVersionIndex(state, project.id, deps.previewConfig).resolve(main.commit).ok : false;
  const mainRow = main ? { branchId: main.branchId, status: main.status, deployedAt: main.deployedAt, previewUrl: main.previewUrl, releasable, version: describe(main.commit) } : undefined;
  const base = { id: project.id, name: project.aliasName || project.name, mainBranch: project.gitDefaultBranch || 'main', main: mainRow, others: targets.length - (target ? 1 : 0) };
  if (!target) return { ...base, state: 'unconnected' as OverviewState };

  const last = runs.find(run => isReleaseRunTerminal(run.status));
  const failed = last && !isSuccessfulReleaseRun(last) && last.failure?.code !== 'release.cancelled' && last.commitSha !== live?.commitSha ? last : undefined;
  const open = deps.orders.store.list(project.id).find(order => !isReleaseOrderEnded(order) && order.status !== 'scheduled'
    && releaseOrderItems(order).some(item => item.targetId === target.id && ['queued', 'awaiting-approval', 'starting', 'running'].includes(item.state)));
  const item = open && releaseOrderItems(open).find(row => row.targetId === target.id);
  const flying = runs.some(isReleaseRunInFlight);
  const health = readReleaseHealthSnapshot(target);
  const behind = live ? rail.positions[target.id]?.behindCount ?? null : null;
  const decide = (): OverviewState => {
    if (flying || (item && item.state !== 'awaiting-approval')) return 'running';
    if (item) return 'approval';
    if (health.status === 'failed') return 'down';
    if (failed) return 'failed';
    if (!releasable) return 'no-main';
    if (!live) return 'first';
    if (live.commitSha === main!.commit) return 'current';
    return behind ? 'behind' : 'differs';
  };
  return {
    ...base, state: decide(),
    production: {
      id: target.id, name: target.name, url: siteUrl(target), health: health.status === 'healthy' ? 'healthy' as const : health.status === 'failed' ? 'down' as const : 'unknown' as const,
      version: describe(live?.commitSha), releasedAt: live?.finishedAt || live?.startedAt, releasedBy: live ? releaseActorName(live.operator) : undefined,
      behind, orderId: open?.id, mine: open ? isReleaseApplicant(actor, open.createdBy) : undefined, ...(failed ? { failure: { runId: failed.releaseId, reason: releaseFailureFacts(failed).reason, at: failed.finishedAt } } : {}),
    },
  };
}

/** 站点首页：健康检查地址去掉路径。 */
function siteUrl(target: ReleaseTarget): string | undefined {
  try { return new URL(target.ssh?.healthcheckUrl || '').origin; } catch { return undefined; }
}

export async function buildReleaseOverview(deps: ReleaseHubDeps, projects: Project[], actor: string, nowMs = Date.now()) {
  type Row = Awaited<ReturnType<typeof projectRow>>;
  const rows: Row[] = []; const unreadable: Array<{ id: string; name: string }> = [];
  const waiting = [...projects];
  // 每个项目要读几次本地 Git：一次只读几个，不把机器占满。
  await Promise.all(Array.from({ length: Math.min(PARALLEL, waiting.length) }, async () => {
    for (let project = waiting.shift(); project; project = waiting.shift()) {
      try { rows.push(await projectRow(deps, project, actor)); }
      catch (error) { console.error('[release-overview]', project.id, error); unreadable.push({ id: project.id, name: project.aliasName || project.name }); }
    }
  }));
  rows.sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state) || a.name.localeCompare(b.name, 'zh'));
  const names = new Map(projects.map(project => [project.id, project.aliasName || project.name]));
  const runs: ReleaseRun[] = projects.flatMap(project => deps.state.getReleaseRuns({ projectId: project.id }).slice(0, RECENT))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, RECENT);
  return {
    now: new Date(nowMs).toISOString(), projects: rows, unreadable,
    recent: runs.map(run => ({ runId: run.releaseId, projectId: run.projectId, project: names.get(run.projectId) || run.projectId, env: deps.state.getReleaseTarget(run.targetId)?.name || run.targetId,
      short: run.commitSha.slice(0, 7), at: run.finishedAt || run.startedAt, by: releaseActorName(run.operator),
      status: isReleaseRunInFlight(run) ? 'running' as const : isSuccessfulReleaseRun(run) ? 'success' as const : run.failure?.code === 'release.cancelled' ? 'cancelled' as const : 'failed' as const })),
  };
}
