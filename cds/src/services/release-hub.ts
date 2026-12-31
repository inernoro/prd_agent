/**
 * 发布中心总览：环境、版本、发布单、待处理、最近发布，一次算齐。
 *
 * 所有结论都在这里得出，页面只展示。每个数都来自既有来源：执行记录、治理记录、存活监控快照、
 * 本地 Git；读不到的一律空着并给原因，不拿 0 或「正常」顶替。
 */
import type { ReleaseRun, ReleaseTarget, ScheduledJob } from '../types.js';
import {
  isReleaseOrderEnded, releaseActorName, releaseOrderItems, releaseOrderWaveState,
  type ReleaseOrder, type ReleaseOrderItem, type ReleaseOrderTrigger,
} from '../domain/release-order.js';
import type { StateService } from './state.js';
import type { ReleaseCommitRailReader } from './release-commit-rail.js';
import type { ReleaseCommitClock } from './release-commit-clock.js';
import type { ReleaseVersionReader } from './release-version-reader.js';
import type { ReleaseOrderService } from './release-order-service.js';
import { branchTip, buildReleaseVersionIndex, mainEnvironment, type PreviewDomainConfig } from './release-version-source.js';
import { readReleaseHealthSnapshot } from './release-health-snapshot.js';
import { computeReleaseDora } from './release-dora.js';
import { normalizeReleaseEnvironment } from './release-environment.js';
import { isReleaseRunInFlight, isReleaseRunTerminal, isSuccessfulReleaseRun } from './release-retention.js';
import { isReleaseApplicant } from './release-governance.js';
import { describePushRule } from './release-push-rules.js';

const FULL_SHA = /^[0-9a-f]{40}$/i;
const TRAIL = 20;
/** 近 24 小时可用率低于它就算「变慢」，提醒看一眼；真正不可用由存活监控判定。 */
export const DEGRADED_AVAILABILITY = 0.99;

export type HubProgress = { done: number; total: number; label: string };
export interface HubViewer { actor: string; human: boolean }

export function runProgress(run: ReleaseRun | undefined): HubProgress | undefined {
  const steps = run?.progress?.steps;
  if (!steps?.length || !isReleaseRunInFlight(run!)) return undefined;
  return { done: steps.filter(step => step.state === 'done').length, total: steps.length, label: steps.find(step => step.state === 'running')?.title || '' };
}

/** 失败的一句话原因和逐条拦截项。拦截项由项目发布脚本按 [拦住] 前缀输出，这里只照抄。 */
export function releaseFailureFacts(run: Pick<ReleaseRun, 'logs' | 'failure' | 'errorMessage'>): { reason: string; blocks: string[]; suggestion?: string } {
  // 一条日志可能是多行：失败时 CDS 会把脚本输出的尾巴整段附进错误里。按行取，同一项只算一次。
  const lines = (run.logs || []).flatMap(log => log.message.split('\n'));
  const pick = (mark: RegExp): string[] => [...new Set(lines.flatMap(line => mark.exec(line)?.[1]?.trim() || []))];
  const blocks = pick(/\[拦住\]\s*(.+)$/).slice(0, 12);
  const advice = blocks.length ? pick(/^\s*建议[:：]\s*(.+)$/)[0] : undefined;
  const raw = run.failure?.summary || run.errorMessage || '发布失败，没有留下原因';
  const reason = blocks.length ? `发布脚本拦住了 ${blocks.length} 项` : raw.split('\n')[0].slice(0, 200);
  const suggestion = advice || run.failure?.suggestedAction;
  return { reason, blocks, ...(suggestion ? { suggestion } : {}) };
}

const shortNameOf = (target: ReleaseTarget, shortName?: string): string => shortName?.trim() || (target.name.length > 6 ? target.name.slice(0, 5) : target.name);
const scriptOf = (target: ReleaseTarget): string => target.strategy?.scriptFile || target.strategy?.command || target.strategy?.composeFile || target.ssh?.deployCommand || '';
const median = (values: number[]): number | undefined => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined;

function ruleText(job: ScheduledJob): string {
  const { schedule } = job;
  const release = (job.actions || (job.target ? [job.target] : [])).find(action => action.type === 'release');
  const approval = release?.type === 'release' && Boolean(release.requireApproval);
  if (schedule.type === 'push') return `${schedule.branchPattern}：${describePushRule(schedule, approval)}`;
  const when = schedule.type === 'daily' ? `每天 ${schedule.timeOfDay}` : schedule.type === 'interval' ? `每 ${schedule.intervalMinutes} 分钟` : '手动触发';
  const what = release?.type === 'release' && release.source.kind === 'promote' ? '发另一个环境当前那一版' : '发分支最新一版';
  return `${job.name}：${when}，${what}${approval ? '，需手动批准' : ''}`;
}

export interface ReleaseHubDeps {
  state: StateService;
  orders: ReleaseOrderService;
  rail: ReleaseCommitRailReader;
  versions: ReleaseVersionReader;
  clock: ReleaseCommitClock;
  previewConfig?: PreviewDomainConfig;
}

export async function buildReleaseHub(deps: ReleaseHubDeps, projectId: string, viewer: HubViewer, nowMs = Date.now()) {
  const { state } = deps;
  const project = state.getProject(projectId)!;
  const targets = state.getReleaseTargets(projectId).filter(target => target.lifecycle !== 'archived' && target.isEnabled);
  const runs = state.getReleaseRuns({ projectId });
  const orders = deps.orders.store.list(projectId);
  const orderOfRun = new Map(orders.flatMap(order => releaseOrderItems(order).flatMap(item => item.runId ? [[item.runId, order] as const] : [])));
  const runById = new Map(runs.map(run => [run.releaseId, run]));
  const liveOf = new Map(targets.map(target => [target.id, runs.find(run => run.targetId === target.id && isSuccessfulReleaseRun(run))]));

  const mainBranch = project.gitDefaultBranch || 'main';
  const main = state.getBranchesForProject(projectId).find(branch => branch.branch === mainBranch);
  const rail = await deps.rail.read({ projectId, branch: mainBranch, headSha: main?.githubCommitSha,
    targets: targets.map(target => ({ targetId: target.id, commitSha: liveOf.get(target.id)?.commitSha || '' })) });

  /* ── 环境 ── */
  const triggerOf = (run: ReleaseRun): ReleaseOrderTrigger => orderOfRun.get(run.releaseId)?.trigger || (run.rollbackOf ? 'rollback' : 'manual');
  const activityOf = (targetId: string) => {
    let found: { order: ReleaseOrder; wave: number; item: ReleaseOrderItem } | undefined;
    for (const order of [...orders].reverse()) {
      if (isReleaseOrderEnded(order)) continue;
      order.waves.forEach((wave, index) => wave.items.forEach(item => {
        if (item.targetId !== targetId || !['queued', 'awaiting-approval', 'starting', 'running'].includes(item.state)) return;
        const rank = (row: { order: ReleaseOrder; item: ReleaseOrderItem }) => row.item.state === 'running' || row.item.state === 'starting' ? 0 : row.order.status === 'scheduled' ? 2 : 1;
        const next = { order, wave: index + 1, item };
        if (!found || rank(next) < rank(found)) found = next;
      }));
    }
    if (!found) return undefined;
    const { order, wave, item } = found;
    const scheduled = order.status === 'scheduled';
    const previous = order.waves[wave - 2];
    return {
      orderId: order.id, number: order.number, by: releaseActorName(order.createdBy), commit: order.commitSha, wave, waveCount: order.waves.length, runId: item.runId,
      state: scheduled ? 'scheduled' as const : item.state === 'starting' ? 'running' as const : item.state as 'queued' | 'running' | 'awaiting-approval',
      startedAt: item.startedAt, scheduledAt: order.scheduledAt, progress: runProgress(runById.get(item.runId || '')),
      waitingFor: item.state !== 'queued' ? undefined : previous?.observeUntil && Date.parse(previous.observeUntil) > nowMs ? 'observe' as const : 'wave' as const,
    };
  };
  const jobs = state.listScheduledJobs(projectId);
  const rules = jobs.flatMap(job => (job.actions || (job.target ? [job.target] : [])).flatMap(action => action.type !== 'release' ? [] : [{
    id: job.id, envId: action.targetId, kind: job.schedule.type === 'push' ? 'push' as const : 'schedule' as const, text: ruleText(job), enabled: job.enabled,
    ...(job.nextRunAt ? { nextAt: job.nextRunAt } : {}), ...(job.autoDisabledReason ? { note: job.autoDisabledReason } : {}),
  }]));

  const environments = targets.map(target => {
    const mine = runs.filter(run => run.targetId === target.id);
    const live = liveOf.get(target.id);
    const lastDone = mine.find(run => isReleaseRunTerminal(run.status));
    const failed = lastDone && !isSuccessfulReleaseRun(lastDone) && lastDone.failure?.code !== 'release.cancelled' ? lastDone : undefined;
    const probe = readReleaseHealthSnapshot(target);
    const slow = probe.status === 'healthy' && typeof probe.availability24h === 'number' && probe.availability24h < DEGRADED_AVAILABILITY;
    const missed = (probe.sampleCount24h || 0) - (probe.upCount24h || 0);
    const kind = normalizeReleaseEnvironment(target.environment);
    const note = deps.orders.store.environment(target.id);
    const customer = note?.audience === 'customer';
    const took = mine.filter(run => isSuccessfulReleaseRun(run) && run.finishedAt).slice(0, 5).map(run => (Date.parse(run.finishedAt!) - Date.parse(run.startedAt)) / 1000);
    const typical = median(took);
    return {
      id: target.id, name: target.name, short: shortNameOf(target, note?.shortName), group: customer ? 'customer' as const : 'internal' as const,
      kind: customer ? 'customer' : kind, environment: kind, canonical: target.isCanonical !== false, primary: Boolean(target.isCanonical) && kind === 'production' && !customer,
      host: target.ssh?.host || '', user: target.ssh?.user || '', port: target.ssh?.port || 22, hostRef: target.ssh?.privateKeyRef || '', url: target.ssh?.healthcheckUrl || undefined, appPath: target.ssh?.appPath || '', script: scriptOf(target), mode: target.strategy?.mode || 'existing-script',
      ...(target.governance?.required ? { approval: { approver: '另一位成员', note: '这个环境要另一位成员批准才能发' } } : {}),
      health: {
        status: probe.status === 'failed' ? 'down' as const : probe.status === 'healthy' ? (slow ? 'degraded' as const : 'healthy' as const) : 'unknown' as const,
        ...(typeof probe.availability24h === 'number' ? { availability24h: probe.availability24h } : {}),
        ...(typeof probe.p95Ms24h === 'number' ? { p95Ms: probe.p95Ms24h } : {}),
        series: probe.hourly24h || Array.from({ length: 24 }, () => null),
        note: probe.message || (slow ? `近 24 小时可用率 ${(probe.availability24h! * 100).toFixed(2)}%，${missed} 次探测没通过` : undefined),
        ...(probe.status !== 'unknown' ? { checkedAt: probe.checkedAt } : {}),
      },
      commit: live?.commitSha, releasedAt: live?.finishedAt || live?.startedAt, releasedBy: live ? releaseActorName(live.operator) : undefined,
      behind: live ? rail.positions[target.id]?.behindCount ?? null : undefined, behindReason: rail.positions[target.id]?.reason,
      ...(failed ? { lastFailure: { runId: failed.releaseId, orderId: orderOfRun.get(failed.releaseId)?.id || '', commit: failed.commitSha, at: failed.finishedAt, ...releaseFailureFacts(failed), recheck: note?.recheck?.runId === failed.releaseId ? note.recheck : undefined } } : {}),
      activity: activityOf(target.id), rule: rules.find(rule => rule.envId === target.id),
      trail: mine.filter(run => isReleaseRunTerminal(run.status)).slice(0, TRAIL).map(run => ({ runId: run.releaseId, orderId: orderOfRun.get(run.releaseId)?.id || '', number: orderOfRun.get(run.releaseId)?.number,
        commit: run.commitSha, status: isSuccessfulReleaseRun(run) ? 'success' as const : 'failed' as const, at: run.finishedAt, by: releaseActorName(run.operator), trigger: triggerOf(run) })),
      createdAt: target.createdAt, ...(typical ? { typicalSec: Math.max(1, Math.round(typical)) } : {}),
    };
  }).sort((a, b) => ENV_RANK(a) - ENV_RANK(b) || (a.createdAt || '').localeCompare(b.createdAt || ''));

  /* ── 版本 ── */
  const interesting = [...new Set([...environments.flatMap(env => [env.commit, env.lastFailure?.commit, env.activity?.commit]), ...orders.slice(0, 20).map(order => order.commitSha)])]
    .filter((sha): sha is string => Boolean(sha && FULL_SHA.test(sha)));
  const head = rail.rail.nodes[0]?.sha || '';
  const otherBranches = state.getBranchesForProject(projectId).filter(branch => branch.branch !== mainBranch && branch.status === 'running' && FULL_SHA.test(branchTip(branch))).slice(0, 60);
  const history = await deps.versions.list(projectId, head, [...interesting, ...otherBranches.map(branchTip)]);
  const facts = new Map(history.commits.map(commit => [commit.sha, commit]));
  // 分支末端只借它的提交说明，不进版本矩阵。
  const meta = new Map(history.commits.filter((commit, index) => index < (history.mainCount || 0) || interesting.includes(commit.sha)).map(commit => [commit.sha, commit]));
  // 本地仓库里没有的提交，用发布时记下的说明兜底；再没有就只剩提交号。
  for (const sha of interesting) if (!meta.has(sha)) {
    const known = deps.clock.getMeta(projectId, sha);
    meta.set(sha, { sha, subject: known?.subject || '', author: known?.author || '', at: known?.at || runs.find(run => run.commitSha === sha)?.startedAt || '' });
  }
  const releasable = buildReleaseVersionIndex(state, projectId, deps.previewConfig);
  const describe = (sha: string, branch?: string) => {
    const commit = meta.get(sha) || facts.get(sha);
    const source = releasable.resolve(sha);
    return {
      sha, short: sha.slice(0, 7), tag: history.tags[sha], subject: commit?.subject || '', author: commit?.author || '', at: commit?.at || '',
      ...(branch ? { branch } : {}), releasable: source.ok, ...(source.ok ? {} : { blockedReason: source.reason }),
      envIds: environments.filter(env => env.commit === sha).map(env => env.id),
      rolling: environments.filter(env => env.activity && env.activity.commit === sha && env.activity.state !== 'scheduled').map(env => env.id),
      failed: environments.filter(env => env.lastFailure?.commit === sha && env.commit !== sha).map(env => env.id),
    };
  };
  const versions = [...meta.keys()].map((sha, index) => ({ ...describe(sha), onMain: index < (history.mainCount || 0) }));
  // 其他分支的最新一版：不进矩阵，只在「选版本」里给，原来能按分支发的照样能发。
  const branches = otherBranches.map(branch => ({ ...describe(branchTip(branch), branch.branch), onMain: false, at: branch.lastDeployAt || branch.createdAt || '' }));

  /* ── 发布单 ── */
  const governance = state.getReleaseGovernance().authorizations;
  const approvalOf = (item: ReleaseOrderItem) => {
    const record = item.authorizationId ? governance[item.authorizationId] : undefined;
    if (!record) return undefined;
    const applicant = isReleaseApplicant(viewer.actor, record.requestedBy);
    return { id: record.id, approver: '另一位成员', applicant, mayReview: record.status === 'pending' && viewer.human && !applicant && Date.parse(record.expiresAt) > nowMs,
      expiresAt: record.expiresAt, ...(record.status === 'approved' ? { approvedAt: record.decidedAt, by: releaseActorName(record.decidedBy) } : {}),
      ...(record.status === 'rejected' || record.status === 'revoked' ? { rejectedAt: record.decidedAt, by: releaseActorName(record.decidedBy), reason: record.decisionReason } : {}) };
  };
  const orderViews = orders.map(order => ({
    id: order.id, number: `#${order.number}`, commit: order.commitSha, tag: history.tags[order.commitSha], subject: meta.get(order.commitSha)?.subject, branch: order.branchName,
    trigger: order.trigger, createdBy: releaseActorName(order.createdBy), createdAt: order.createdAt, note: order.note, source: order.sourceOrderId, ruleId: order.ruleId, adopted: Boolean(order.adopted),
    status: order.status, scheduledAt: order.scheduledAt, startedAt: order.startedAt, finishedAt: order.finishedAt,
    ...(order.cancelledBy ? { cancelledBy: releaseActorName(order.cancelledBy) } : {}), ...(order.haltedReason ? { haltedReason: order.haltedReason } : {}),
    waves: order.waves.map(wave => ({
      name: wave.name, state: order.status === 'scheduled' ? 'pending' as const : releaseOrderWaveState(order, wave, nowMs), startAt: wave.startedAt, observeMin: wave.observeMin, observeUntil: wave.observeUntil,
      items: wave.items.map(item => ({
        envId: item.targetId, name: item.targetName, state: order.status === 'scheduled' && item.state === 'queued' ? 'pending' as const : item.state === 'starting' ? 'running' as const : item.state,
        runId: item.runId, startedAt: item.startedAt, finishedAt: item.finishedAt, error: item.error, progress: runProgress(runById.get(item.runId || '')), approval: approvalOf(item),
      })),
    })),
    events: order.events,
  }));

  /* ── 要处理的 ── */
  const attention: Array<{ id: string; tone: 'warn' | 'bad'; detail: string; action: { kind: 'approve' | 'diagnose' | 'env'; orderId?: string; envId: string; runId?: string } }> = [];
  for (const order of orderViews) for (const item of order.waves.flatMap(wave => wave.items)) {
    if (item.approval?.mayReview && ['pending', 'queued', 'awaiting-approval'].includes(item.state)) attention.push({ id: `approve-${order.id}-${item.envId}`, tone: 'warn',
      detail: item.state === 'awaiting-approval' ? `发布单 ${order.number} 停在这里等你批准` : `发布单 ${order.number}，现在批了轮到时就不用停`, action: { kind: 'approve', orderId: order.id, envId: item.envId } });
  }
  for (const env of environments) {
    if (env.health.status === 'down') attention.push({ id: `down-${env.id}`, tone: 'bad', detail: env.health.note || '健康检查不通过', action: { kind: 'env', envId: env.id } });
    if (env.lastFailure && env.lastFailure.commit !== env.commit && !env.lastFailure.recheck?.ok) {
      const planned = orderViews.some(order => order.status === 'scheduled' && order.waves.some(wave => wave.items.some(item => item.envId === env.id)));
      attention.push({ id: `fail-${env.id}`, tone: 'bad', detail: `${env.lastFailure.reason}${planned ? '；排好的计划发布可能会再撞一次' : ''}`, action: { kind: 'diagnose', envId: env.id, runId: env.lastFailure.runId } });
    }
    if (env.health.status === 'degraded') attention.push({ id: `slow-${env.id}`, tone: 'warn', detail: env.health.note || '健康检查时好时坏', action: { kind: 'env', envId: env.id } });
  }

  const recent = runs.slice(0, 8).map(run => ({ releaseId: run.releaseId, targetId: run.targetId, commitSha: run.commitSha, status: isReleaseRunInFlight(run) ? 'running' : isSuccessfulReleaseRun(run) ? 'success' : run.failure?.code === 'release.cancelled' ? 'cancelled' : 'failed', startedAt: run.startedAt, finishedAt: run.finishedAt,
    orderId: orderOfRun.get(run.releaseId)?.id || '', trigger: triggerOf(run), actor: releaseActorName(run.operator), step: isReleaseRunInFlight(run) ? run.progress?.currentStepId || null : null }));
  const windowDays = 30;
  const dora = computeReleaseDora(runs, { windowDays, nowMs });
  const inWindow = runs.filter(run => isReleaseRunTerminal(run.status) && Date.parse(run.startedAt) >= nowMs - windowDays * 86_400_000);

  return {
    project: { id: project.id, name: project.aliasName || project.name, repo: project.githubRepoFullName || '', mainBranch },
    main: mainEnvironment(state, project, deps.previewConfig),
    me: releaseActorName(viewer.actor), now: new Date(nowMs).toISOString(), environments, versions, branches, versionsNote: history.unavailableReason || rail.rail.unavailableReason,
    orders: orderViews, rules, attention, recent,
    stats: { windowDays, total: inWindow.length, failed: dora.changeFailure.failed, ratio: dora.changeFailure.ratio, recoveryP50Ms: dora.recovery.p50Ms },
  };
}

function ENV_RANK(env: { environment: string; group: string; primary: boolean }): number {
  if (env.group === 'customer') return 10;
  return env.environment === 'staging' ? 0 : env.primary ? 1 : env.environment === 'production' ? 2 : 3;
}
