/**
 * 发布中心接口：总览、发布单、历史、完整输出、上线前差异。
 *
 * 这里只做「谁能看、谁能动」和参数校验；编排在 ReleaseOrderService，执行与检查在 ReleaseService，
 * 审批在 ReleaseGovernanceService。没有第二条能绕开它们的发布入口。
 */
import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { StateService } from '../services/state.js';
import type { ReleaseRun, ReleaseTarget } from '../types.js';
import type { ReleaseService } from '../services/release-service.js';
import { ReleaseGovernanceError, isReleaseApplicant, type ReleaseGovernanceService } from '../services/release-governance.js';
import { ReleaseOrderError, type ReleaseOrderService } from '../services/release-order-service.js';
import { buildReleaseHub, releaseFailureFacts, type ReleaseHubDeps } from '../services/release-hub.js';
import { buildReleaseOverview } from '../services/release-overview.js';
import { isKeyReleaseLine, KEEP_RAW_LOG_DAYS, KEEP_RAW_LOGS_PER_TARGET, type ReleaseLogArchive, type ReleaseRunSummary } from '../services/release-log-archive.js';
import { isReleaseRunInFlight, isReleaseRunTerminal, isSuccessfulReleaseRun } from '../services/release-retention.js';
import { resolveReleaseFirstEventSeq } from '../services/release-log-buffer.js';
import { normalizeReleaseEnvironment } from '../services/release-environment.js';
import { resolveReleaseActorFromRequest } from '../services/release-actor.js';
import { isAuthenticatedHuman } from '../services/human-auth.js';
import { canHumanAccessProject, logPayloadForHumanView } from '../services/human-project-access.js';
import { releaseActorName, releaseOrderItems, type ReleaseOrder, type ReleaseOrderTrigger } from '../domain/release-order.js';
import { assertProjectAccess } from './projects.js';
import { rejectProjectMismatch, rejectUnscopedAiMutation } from './releases.js';

export interface ReleaseHubRouterDeps extends ReleaseHubDeps {
  state: StateService;
  releases: ReleaseService;
  governance: ReleaseGovernanceService;
  archive: ReleaseLogArchive;
}

type HubCheck = { id: string; label: string; status: 'pass' | 'warn' | 'fail' | 'skip'; message: string; blocking: boolean };
const PAGE = 20;
const USER_TRIGGERS: readonly ReleaseOrderTrigger[] = ['manual', 'promote', 'retry'];

/** 与前端同一套宽松匹配：不计较大小写、全角半角、空格连字符、版本号前的 v 和单号前的 #。 */
export function looseText(value: string | undefined | null): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\-_/·.]+/g, '').replace(/^[v#]/, '');
}

export function createReleaseHubRouter(deps: ReleaseHubRouterDeps): Router {
  const router = Router();
  const { state, orders, releases, governance, archive } = deps;

  const allowed = (req: Request, res: Response, projectId: string | undefined, write = false): projectId is string => {
    if (!projectId || !state.getProject(projectId)) { res.status(404).json({ error: '项目或发布记录不存在' }); return false; }
    if (rejectProjectMismatch(req, res, projectId)) return false;
    if (!canHumanAccessProject(req, state, projectId)) { res.status(403).json({ error: '没有这个项目的访问权限' }); return false; }
    return !(write && rejectUnscopedAiMutation(req, res));
  };
  const fail = (res: Response, error: unknown): void => {
    const known = error instanceof ReleaseOrderError || error instanceof ReleaseGovernanceError;
    if (!known) console.error('[release-hub]', error);
    res.status(known ? 409 : 500).json({ error: known ? (error as Error).message : '发布中心暂时不可用，请刷新后重试' });
  };
  const queryProject = (req: Request): string | undefined => typeof req.query.project === 'string' ? req.query.project
    : (req as unknown as { cdsProjectKey?: { projectId: string } }).cdsProjectKey?.projectId;
  const orderFor = (req: Request, res: Response, write = true): ReleaseOrder | undefined => {
    const order = orders.store.get(req.params.id);
    if (!order) { res.status(404).json({ error: '发布单不存在' }); return undefined; }
    return allowed(req, res, order.projectId, write) ? order : undefined;
  };
  const targetFor = (req: Request, res: Response, write = true): ReleaseTarget | undefined => {
    const target = state.getReleaseTarget(req.params.id);
    if (!target) { res.status(404).json({ error: '环境不存在' }); return undefined; }
    return allowed(req, res, target.projectId, write) ? target : undefined;
  };

  /** 内容没变只回一个标记：页面每两秒问一次，列表很长时省下整份传输。 */
  router.get('/releases/hub', async (req, res) => {
    const projectId = queryProject(req);
    if (!allowed(req, res, projectId)) return;
    try {
      const actor = resolveReleaseActorFromRequest(req);
      const data = logPayloadForHumanView(req, await buildReleaseHub(deps, projectId, { actor, human: isAuthenticatedHuman(req) }));
      const etag = crypto.createHash('sha1').update(JSON.stringify({ ...data, now: '' })).digest('base64url');
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(req.query.since === etag ? { unchanged: true, now: data.now, etag } : { ...data, etag });
    } catch (error) { fail(res, error); }
  });

  /** 全部项目：只列这个人看得到的；项目凭证只看得到自己那个项目。 */
  router.get('/releases/overview', async (req, res) => {
    try {
      const projects = state.getProjects().filter(project => project.kind !== 'shared-service'
        && !assertProjectAccess(req as unknown as Parameters<typeof assertProjectAccess>[0], project.id) && canHumanAccessProject(req, state, project.id));
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(logPayloadForHumanView(req, await buildReleaseOverview(deps, projects, resolveReleaseActorFromRequest(req))));
    } catch (error) { fail(res, error); }
  });

  router.get('/releases/orders', (req, res) => {
    const projectId = queryProject(req);
    if (allowed(req, res, projectId)) res.json({ orders: orders.store.list(projectId) });
  });

  router.post('/releases/orders/preflight', async (req, res) => {
    const { projectId, commit, envIds, rollback } = (req.body || {}) as Record<string, unknown>;
    if (!allowed(req, res, typeof projectId === 'string' ? projectId : undefined)) return;
    if (typeof commit !== 'string' || !Array.isArray(envIds) || envIds.length === 0 || envIds.length > 30 || !envIds.every(id => typeof id === 'string')) {
      res.status(400).json({ error: '请选择版本和环境' }); return;
    }
    const targets = envIds.map(id => state.getReleaseTarget(id));
    if (targets.some(target => !target || target.projectId !== projectId)) { res.status(404).json({ error: '环境不存在' }); return; }
    try {
      const actor = resolveReleaseActorFromRequest(req);
      const environments = await Promise.all((targets as ReleaseTarget[]).map(target => checkEnvironment(target, commit, actor, rollback === true)));
      res.json(logPayloadForHumanView(req, { commit, checkedAt: new Date().toISOString(), environments }));
    } catch (error) { fail(res, error); }
  });

  /** 回滚用的是这个环境以前成功那次的产物，不看这一版现在还能不能从分支发出来。 */
  const VERSION_SOURCE_CHECKS = ['branch', 'commit', 'artifact', 'release-ci', 'hotfix-images', 'release-script', 'deploy-command'];

  async function checkEnvironment(target: ReleaseTarget, commit: string, operator: string, rollback = false) {
    const live = state.getLatestSuccessfulReleaseRun(target.id);
    if (live?.commitSha === commit) return { envId: target.id, skip: true, items: [{ id: 'same', label: '版本', status: 'skip', message: '已经是这一版，会跳过', blocking: false }] as HubCheck[] };
    const items: HubCheck[] = [];
    const version = orders.resolveVersion(target.projectId, commit);
    const previous = rollback ? state.getReleaseRuns({ targetId: target.id }).find(run => run.commitSha === commit && isSuccessfulReleaseRun(run)) : undefined;
    if (rollback) items.push(previous ? { id: 'version', label: '版本', status: 'pass', message: '这个环境成功发过这一版', blocking: false }
      : { id: 'version', label: '版本', status: 'fail', message: '这个环境没有成功发过这一版，不能回滚到它', blocking: true });
    if (rollback && !previous) return { envId: target.id, skip: false, items };
    if (!version.ok && !previous) return { envId: target.id, skip: false, items: [{ id: 'version', label: '版本', status: 'fail', message: version.reason, blocking: true }] as HubCheck[] };
    const result = await releases.preflight({ branchId: version.ok ? version.branchId : previous!.branchId, targetId: target.id, operator, orderId: 'preflight',
      previewUrl: version.ok && version.kind === 'tip' ? version.previewUrl : '', ...(version.ok && version.kind === 'pinned' ? { batchSource: version.source } : {}) });
    // 审批在发布单里单独走，这里只提醒，不算失败。
    items.push(...result.checks.filter(check => check.id !== 'independent-approval' && !(rollback && VERSION_SOURCE_CHECKS.includes(check.id))).map(check => ({ ...check })));
    // 审批要绑定一份留存的部署产物；没有就批不了。先说出来，不要等点了发布才失败。
    if (!rollback && version.ok && version.kind === 'pinned' && !version.deploymentVersionId && orders.needsApproval({ trigger: 'manual', branchName: '' }, target)) {
      items.push({ id: 'approval-artifact', label: '审批', status: 'fail', message: '这一版没有留存部署版本，需要审批的环境不能发它', blocking: true });
    }
    const comparison = live ? await deps.versions.preview(target.projectId, live.commitSha, commit) : undefined;
    if (comparison?.unavailableReason) items.push({ id: 'direction', label: '方向', status: 'warn', message: `没法确认是升级还是回到旧版：${comparison.unavailableReason}`, blocking: false });
    if (comparison?.backwards) items.push({ id: 'direction', label: '方向', status: 'warn', message: `这是回到旧版：撤回 ${comparison.commits.length}${comparison.truncated ? ' 个以上' : ' 个'}提交`, blocking: false });
    if (normalizeReleaseEnvironment(target.environment) === 'production') {
      const stages = state.getReleaseTargets(target.projectId).filter(row => row.lifecycle !== 'archived' && normalizeReleaseEnvironment(row.environment) === 'staging');
      const seen = stages.some(stage => state.getReleaseRuns({ targetId: stage.id }).some(run => run.commitSha === commit && isSuccessfulReleaseRun(run)));
      if (stages.length && !seen) items.push({ id: 'staging', label: '预发', status: 'warn', message: `预发还没跑过 ${commit.slice(0, 7)}`, blocking: false });
    }
    const other = orders.store.list(target.projectId).find(order => ['running', 'awaiting-approval'].includes(order.status)
      && releaseOrderItems(order).some(item => item.targetId === target.id && ['queued', 'awaiting-approval', 'starting', 'running'].includes(item.state)));
    if (other) items.push({ id: 'rival', label: '另一张发布单', status: 'warn', message: `发布单 #${other.number}（${releaseActorName(other.createdBy)}）也要发 ${target.name}（${other.commitSha.slice(0, 7)}）。两边都会执行，最后发完的那版留在线上`, blocking: false });
    if (!target.governance?.required && result.checks.some(check => check.id === 'independent-approval' && check.status === 'fail')) items.push({ id: 'approval', label: '审批', status: 'warn', message: '提交后要另一位成员批准才会开始', blocking: false });
    return { envId: target.id, skip: false, items };
  }

  router.post('/releases/orders', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
    if (!allowed(req, res, projectId, true)) return;
    const waves = body.waves;
    if (typeof body.commit !== 'string' || !Array.isArray(waves) || waves.length > 10 || !waves.every(wave => Array.isArray(wave) && wave.every(id => typeof id === 'string'))) {
      res.status(400).json({ error: '请选择版本和环境' }); return;
    }
    const scheduleMin = body.scheduleMin === undefined || body.scheduleMin === null ? undefined : Number(body.scheduleMin);
    if (scheduleMin !== undefined && !(Number.isFinite(scheduleMin) && scheduleMin > 0)) { res.status(400).json({ error: '计划时间不正确' }); return; }
    try {
      const order = await orders.create({
        projectId, commitSha: body.commit, waves: waves as string[][], operator: resolveReleaseActorFromRequest(req),
        waveNames: Array.isArray(body.waveNames) ? body.waveNames.map(String) : undefined, observeMin: Number(body.observeMin) || 0,
        scheduledAt: typeof body.scheduledAt === 'string' ? body.scheduledAt : scheduleMin === undefined ? undefined : new Date(Date.now() + scheduleMin * 60_000).toISOString(),
        note: typeof body.note === 'string' ? body.note : '', trigger: USER_TRIGGERS.includes(body.trigger as ReleaseOrderTrigger) ? body.trigger as ReleaseOrderTrigger : 'manual',
        sourceOrderId: typeof body.source === 'string' ? body.source.slice(0, 80) : undefined, idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
      });
      res.status(201).json({ order: { id: order.id, number: order.number, status: order.status } });
    } catch (error) { fail(res, error); }
  });

  for (const decision of ['approve', 'reject'] as const) router.post(`/releases/orders/:id/${decision}`, async (req, res) => {
    const order = orderFor(req, res);
    if (!order) return;
    if (!isAuthenticatedHuman(req)) { res.status(403).json({ error: '审批需要真实登录的人类账号' }); return; }
    const item = releaseOrderItems(order).find(row => row.targetId === req.body?.envId);
    if (!item?.authorizationId) { res.status(404).json({ error: '这个环境没有等审批的申请' }); return; }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (decision === 'reject' && reason.length < 4) { res.status(400).json({ error: '驳回要写原因，至少 4 个字' }); return; }
    try {
      const actor = resolveReleaseActorFromRequest(req);
      const record = orders.authorizationOf(item);
      if (record && isReleaseApplicant(actor, record.requestedBy)) throw new ReleaseOrderError('不能批准自己发起的发布，请由另一位项目成员批准');
      await governance.decide(item.authorizationId, decision === 'approve' ? 'approved' : 'rejected', actor, reason.length >= 4 ? reason : '同意发布',
        () => canHumanAccessProject(req, state, order.projectId));
      orders.noteDecision(order.id, item.targetId, decision === 'approve' ? 'approved' : 'rejected', actor, reason);
      res.json({ ok: true });
    } catch (error) { fail(res, error); }
  });

  router.post('/releases/orders/:id/cancel', async (req, res) => {
    const order = orderFor(req, res);
    if (!order) return;
    try { res.json({ ok: true, status: (await orders.cancel(order.id, resolveReleaseActorFromRequest(req), req.body?.alsoRunning === true)).status }); }
    catch (error) { fail(res, error); }
  });

  router.post('/releases/orders/:id/items/:targetId/retry', async (req, res) => {
    const order = orderFor(req, res);
    if (!order) return;
    const item = releaseOrderItems(order).find(row => row.targetId === req.params.targetId);
    if (!item || !['failed', 'paused', 'rejected', 'cancelled'].includes(item.state)) { res.status(409).json({ error: '只有失败、停下或被驳回的环境可以重发' }); return; }
    try {
      const operator = resolveReleaseActorFromRequest(req);
      const note = `重发 #${order.number} 里的${item.targetName}`;
      const next = item.rollbackReleaseId ? await orders.createRollback({ targetId: item.targetId, commitSha: order.commitSha, note, operator })
        : await orders.create({ projectId: order.projectId, commitSha: order.commitSha, waves: [[item.targetId]], waveNames: ['重发'], trigger: 'retry', note, sourceOrderId: order.id, operator });
      res.status(201).json({ order: { id: next.id, number: next.number } });
    } catch (error) { fail(res, error); }
  });

  router.post('/releases/environments/:id/rollback', async (req, res) => {
    const target = targetFor(req, res);
    if (!target) return;
    if (typeof req.body?.commit !== 'string') { res.status(400).json({ error: '请选择要回到哪一版' }); return; }
    try {
      const order = await orders.createRollback({ targetId: target.id, commitSha: req.body.commit, note: typeof req.body.note === 'string' ? req.body.note : '', operator: resolveReleaseActorFromRequest(req) });
      res.status(201).json({ order: { id: order.id, number: order.number } });
    } catch (error) { fail(res, error); }
  });

  /** 处理完再确认一次：对上次失败的那一版重跑发布前检查，结果记在那条记录上。 */
  router.post('/releases/environments/:id/index-recheck', async (req, res) => {
    const target = targetFor(req, res);
    if (!target) return;
    const run = state.getReleaseRuns({ targetId: target.id }).find(row => isReleaseRunTerminal(row.status));
    if (!run || isSuccessfulReleaseRun(run)) { res.status(409).json({ error: '这个环境没有待处理的失败' }); return; }
    try {
      const operator = resolveReleaseActorFromRequest(req);
      const checked = await checkEnvironment(target, run.commitSha, operator);
      const blocked = checked.items.filter(item => item.status === 'fail');
      const message = blocked.length ? blocked.map(item => `${item.label}：${item.message}`).join('；').slice(0, 300) : '发布前检查都通过了，可以重发。脚本自己的检查要等真正执行时才知道';
      orders.store.patchEnvironment(target, { recheck: { runId: run.releaseId, at: new Date().toISOString(), by: operator, ok: blocked.length === 0, message } });
      await orders.store.flush();
      res.json({ ok: blocked.length === 0, message });
    } catch (error) { fail(res, error); }
  });

  router.get('/releases/targets/:id/preview', async (req, res) => {
    const target = targetFor(req, res, false);
    if (!target) return;
    const commit = typeof req.query.commit === 'string' ? req.query.commit : '';
    if (!/^[0-9a-f]{40}$/i.test(commit)) { res.status(400).json({ error: '需要完整的 40 位提交号' }); return; }
    try { res.json(await deps.versions.preview(target.projectId, state.getLatestSuccessfulReleaseRun(target.id)?.commitSha || '', commit)); }
    catch (error) { fail(res, error); }
  });

  router.get('/releases/history', (req, res) => {
    const projectId = queryProject(req);
    if (!allowed(req, res, projectId)) return;
    const live = new Map(state.getReleaseRuns({ projectId }).filter(run => !isReleaseRunInFlight(run)).map(run => [run.releaseId, run]));
    const summaries = new Map(archive.list(projectId).map(row => [row.releaseId, row]));
    const kept = new Map(orders.store.list(projectId).flatMap(order => releaseOrderItems(order).flatMap(item => item.runId ? [[item.runId, order.number] as const] : [])));
    const orderNumber = (run: ReleaseRun | ReleaseRunSummary) => kept.get(run.releaseId) ?? summaries.get(run.releaseId)?.orderNumber;
    const nameOf = new Map(state.getReleaseTargets(projectId, { includeArchived: true }).map(target => [target.id, target.name]));
    const { target, status, q, cursor, run: only } = req.query as Record<string, string | undefined>;
    const query = looseText(q);
    const subject = (sha: string) => deps.clock.getMeta(projectId, sha)?.subject;
    const all: Array<ReleaseRun | ReleaseRunSummary> = [...live.values(), ...[...summaries.values()].filter(row => !live.has(row.releaseId))]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const matched = all.filter(run => (!only || run.releaseId === only) && (!target || run.targetId === target)
      && (!status || (status === 'success') === isSuccessfulReleaseRun(run))
      && (!query || looseText(run.commitSha).startsWith(query) || [subject(run.commitSha), releaseActorName(run.operator), String(orderNumber(run) ?? ''), nameOf.get(run.targetId)]
        .some(field => looseText(field).includes(query))));
    const from = Math.max(0, Math.trunc(Number(cursor)) || 0);
    res.json(logPayloadForHumanView(req, {
      total: matched.length, nextCursor: from + PAGE < matched.length ? String(from + PAGE) : null,
      retention: { keepPerTarget: KEEP_RAW_LOGS_PER_TARGET, keepLogsDays: KEEP_RAW_LOG_DAYS, prunedSummaryKept: true },
      runs: matched.slice(from, from + PAGE).map(run => ({ ...describeRun(run, summaries.get(run.releaseId)), targetName: nameOf.get(run.targetId) || run.targetId, orderNumber: orderNumber(run) })),
    }));
  });

  function describeRun(run: ReleaseRun | ReleaseRunSummary, summary?: ReleaseRunSummary) {
    const stored = 'logs' in run ? run.logs || [] : [];
    const { logs: _logs, ...rest } = run as ReleaseRun;
    const raw = archive.has(run.releaseId);
    return { ...rest, operatorName: releaseActorName(run.operator), subject: deps.clock.getMeta(run.projectId, run.commitSha)?.subject, logs: [], logCount: summary?.rawLines ?? stored.length,
      ...('logs' in run && run.logs?.length && !isSuccessfulReleaseRun(run) ? { failureReason: releaseFailureFacts(run).reason } : {}),
      archive: { rawLines: summary?.rawLines ?? stored.length, storedLines: stored.length, foldedRedraws: 0, keyLines: summary?.keyLines ?? stored.filter(isKeyReleaseLine).length,
        ...(summary ? { archivedAt: summary.archivedAt } : {}), location: raw ? 'archive' as const : stored.length ? 'live' as const : 'pruned' as const } };
  }

  /** 完整输出：优先归档原文；没有归档就给状态库里剩下的那段，并说明不完整。 */
  router.get('/releases/runs/:id/logs', (req, res) => {
    const run = state.getReleaseRun(req.params.id);
    const projectId = run?.projectId || state.getProjects().map(project => project.id).find(id => archive.list(id).some(row => row.releaseId === req.params.id));
    if (!allowed(req, res, projectId)) return;
    const raw = archive.read(req.params.id);
    const stored = run?.logs || [];
    const useRaw = Boolean(raw && raw.length >= stored.length);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(logPayloadForHumanView(req, { releaseId: req.params.id, running: Boolean(run && isReleaseRunInFlight(run)), logs: useRaw ? raw : stored,
      ...(!useRaw && run && stored.length ? { firstEventSeq: resolveReleaseFirstEventSeq(run) } : {}),
      complete: useRaw || Boolean(run && stored.length > 0 && resolveReleaseFirstEventSeq(run) <= 1 && !stored.some(log => /truncated/.test(log.message))) }));
  });

  return router;
}
