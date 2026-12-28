import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import type { StateService } from '../services/state.js';
import type { AuthService } from '../services/auth-service.js';
import type { CdsUser } from '../domain/auth.js';
import { isAuthenticatedHuman, isHumanSystemOwner } from '../services/human-auth.js';
import { accountAdministrationScope, canManageAccountScope, humanPrincipalId, supportsHumanProjectGrant, beginHumanProjectGrantUpdate, isHumanProjectGrantUpdatePending,
  humanProjectGrantUpdateStatus, markHumanProjectGrantRecovery,
  boundedHumanAccessFlush as boundedFlush, reconcileHumanAccessRestore as reconcileGrantRestore,
  type FinishHumanAccessUpdate } from '../services/human-project-access.js';

export function createUserProjectAccessRouter(deps: {
  stateService: StateService; authService: AuthService;
  canApprovePreviewRequest?: (req: Request, requestId: string, projectId: string, subject: string) => Promise<boolean>;
}): Router {
  const router = Router();
  const { stateService: state, authService: auth } = deps;
  const handle = async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const previewRequest: unknown = req.method === 'POST' ? req.body?.previewRequestId : undefined;
    const actor = (req as typeof req & { cdsUser?: CdsUser }).cdsUser;
    const scopedAdmin = previewRequest === undefined && !isHumanSystemOwner(req);
    if (scopedAdmin && (!actor?.isAdministrator || actor.authProvider === 'sso' || !isAuthenticatedHuman(req))) {
      res.status(403).json({ error: '需要系统所有者或账号管理员权限。' }); return;
    }
    const previewApproved = () => typeof previewRequest === 'string' && req.is('application/json')
      && req.headers['sec-fetch-site'] !== 'cross-site'
      && deps.canApprovePreviewRequest?.(req, previewRequest, req.params.projectId, req.params.id);
    let finishUpdate: FinishHumanAccessUpdate | undefined;
    let durable = false;
    let cleanupPending = false;
    let recoveryUncertain = false;
    try {
      if (previewRequest !== undefined && !await previewApproved()) {
        res.status(403).json({ error: '没有可由你处理的预览访问申请。' }); return;
      }
      const user = await auth.findUserById(req.params.id);
      if (!user || (scopedAdmin && !canManageAccountScope(state, actor!, user))) {
        res.status(404).json({ error: '当前管理范围内没有该账号。' }); return;
      }
      const allowed = scopedAdmin ? accountAdministrationScope(state, actor!.id) : undefined;
      const principalId = humanPrincipalId(user.id);
      if (isHumanProjectGrantUpdatePending(state, principalId)) {
        const update = humanProjectGrantUpdateStatus(state, principalId);
        res.status(409).json({ error: update?.reconciling
          ? '授权存储尚未恢复，正在核对并恢复原授权；请恢复存储后刷新。'
          : '此账号的项目授权正在保存，请稍后刷新并重试。', update }); return;
      }
      const current = () => state.getProjectGrants().filter(g => g.principalId === principalId && !g.revokedAt);
      if (req.method !== 'GET') {
        if (user.isSystemOwner) {
          res.status(400).json({ error: '系统所有者始终可访问全部项目，无需逐项授权。' }); return;
        }
        const includeFuture = req.method === 'PUT' ? req.body?.includeFutureProjects : undefined;
        if (includeFuture !== undefined && typeof includeFuture !== 'boolean') {
          res.status(400).json({ error: '请重新选择是否自动授权未来项目。' }); return;
        }
        if (includeFuture === true && !isHumanSystemOwner(req)) {
          res.status(403).json({ error: '请联系系统所有者开通未来项目授权。' }); return;
        }
        const input = req.method === 'POST' ? [...current().map(grant => grant.projectId), req.params.projectId] : req.body?.projectIds;
        if (!Array.isArray(input) || input.some(id => typeof id !== 'string')) {
          res.status(400).json({ error: '请选择可操作分支的项目。' }); return;
        }
        if (allowed && input.some(id => !allowed.has(id))) {
          res.status(403).json({ error: '只能授予当前管理员已获授权的项目。' }); return;
        }
        if (input.some(id => !supportsHumanProjectGrant(state.getProject(id)))) {
          res.status(400).json({ error: '请选择可操作分支的项目；共享服务暂不支持账号项目授权。' }); return;
        }
        const ids = new Set<string>(input.map(id => state.getProject(id)!.id));
        const known: unknown = req.method === 'PUT' ? req.body?.knownProjectIds : undefined;
        if (known !== undefined && (!Array.isArray(known) || known.some(id => typeof id !== 'string'))) {
          res.status(400).json({ error: '请重新加载项目列表。' }); return;
        }
        if (!actor) { res.sendStatus(401); return; }
        const actorLogin = actor.username || actor.githubLogin;
        const now = new Date().toISOString();
        finishUpdate = beginHumanProjectGrantUpdate(state, principalId, 'grants');
        if (!finishUpdate) { res.status(409).json({ error: '此账号的项目授权正在保存，请稍后刷新并重试。' }); return; }
        // The first lookup may have awaited across an account disable. Read its
        // status again under the same gate used by account/credential changes.
        const lockedUser = await auth.findUserById(user.id);
        if (!lockedUser) { res.status(404).json({ error: '用户不存在，请刷新用户列表。' }); return; }
        if (previewRequest !== undefined && (lockedUser.status !== 'active' || !await previewApproved())) {
          res.status(403).json({ error: '申请人或审批权限已变化，请刷新申请。' }); return;
        }
        if (allowed) {
          const freshActor = await auth.findUserById(actor.id);
          const freshScope = accountAdministrationScope(state, actor.id);
          if (!freshActor?.isAdministrator || freshActor.status !== 'active' || lockedUser.isAdministrator || lockedUser.isSystemOwner
            || state.getPrincipal(principalId)?.futureProjectGrant
            || [...ids].some(id => !freshScope.has(id)) || current().some(grant => !freshScope.has(grant.projectId))) {
            res.status(403).json({ error: '当前管理范围已更新，请重新打开项目授权。' }); return;
          }
        }
        const priorPrincipal = state.getPrincipal(principalId);
        const priorPolicy = priorPrincipal?.futureProjectGrant;
        const policyChanged = includeFuture !== undefined && includeFuture !== Boolean(priorPolicy);
        const priorGrantIds = new Set(state.getProjectGrants().filter(g => g.principalId === principalId).map(g => g.id));
        const priorCredentialIds = new Set(state.getUserCredentials().filter(c => c.principalId === principalId).map(c => c.id));
        const before = current();
        // Keep automatic grants made since the administrator opened the picker.
        if (Array.isArray(known)) {
          for (const grant of before) {
            if (grant.automatic && !known.includes(grant.projectId)) ids.add(grant.projectId);
          }
        }
        const added = [...ids].filter(id => !before.some(g => g.projectId === id));
        const removed = before.filter(g => !ids.has(g.projectId));
        const removedBefore = removed.map(grant => ({ grant, revokedAt: grant.revokedAt, revokedBy: grant.revokedBy }));
        const createdIds = new Set<string>();
        let createdPrincipal: typeof priorPrincipal;
        let writing: Promise<void> | undefined;
        try {
          if (!priorPrincipal) {
            createdPrincipal = { id: principalId, name: user.username || user.githubLogin, kind: 'human', status: lockedUser.status,
              createdAt: now, createdBy: actorLogin };
            state.addPrincipal(createdPrincipal);
          }
          if (policyChanged) {
            const principal = priorPrincipal ?? createdPrincipal!;
            if (includeFuture) principal.futureProjectGrant = { grantedBy: actorLogin, grantedAt: now };
            else delete principal.futureProjectGrant;
            state.save();
          }
          for (const grant of removed) state.revokeProjectGrant(grant.id, actorLogin);
          for (const projectId of added) {
            const id = `pg_${crypto.randomBytes(6).toString('hex')}`;
            createdIds.add(id);
            state.addProjectGrant({ id, principalId, projectId, origin: 'approved', grantedAt: now, grantedBy: actorLogin });
          }
          writing = state.flush();
          await boundedFlush(writing);
          durable = true;
          const cleared = await finishUpdate();
          finishUpdate = undefined;
          if (!cleared) {
            cleanupPending = true;
            throw new Error('access journal cleanup pending');
          }
        } catch (error) {
          // A confirmed grant write is not rolled back by journal cleanup.
          // Report the known saved outcome and retain its recovery gate.
          if (durable) throw error;
          // Restore only this replacement, never rewind another principal or
          // overwrite independent grants added while the backing store awaited.
          const grants = state.getProjectGrants();
          if (policyChanged) {
            const principal = priorPrincipal ?? createdPrincipal;
            if (principal && priorPolicy) principal.futureProjectGrant = priorPolicy;
            else if (principal) delete principal.futureProjectGrant;
            // Include projects created during the failed write, without touching unrelated grants.
            for (const grant of state.getHumanAccessRecoveries()[principalId].grants) {
              if (grant.automatic && !priorGrantIds.has(grant.id)) grants.push(grant);
            }
          }
          for (let index = grants.length - 1; index >= 0; index--) {
            const grant = grants[index];
            if (createdIds.has(grant.id) || (policyChanged && includeFuture && grant.automatic
              && grant.principalId === principalId && !priorGrantIds.has(grant.id))) grants.splice(index, 1);
          }
          for (const prior of removedBefore) {
            if (prior.revokedAt === undefined) delete prior.grant.revokedAt; else prior.grant.revokedAt = prior.revokedAt;
            if (prior.revokedBy === undefined) delete prior.grant.revokedBy; else prior.grant.revokedBy = prior.revokedBy;
          }
          const independentlyUsed = grants.some(g => g.principalId === principalId && !priorGrantIds.has(g.id))
            || state.getUserCredentials().some(c => c.principalId === principalId && !priorCredentialIds.has(c.id));
          if (createdPrincipal && !independentlyUsed && createdPrincipal.status === lockedUser.status) {
            const principals = state.getPrincipals();
            const index = principals.indexOf(createdPrincipal);
            if (index >= 0) principals.splice(index, 1);
          }
          // As with existing state-store compensation, memory is restored even
          // if the backing store stays down; enqueue the restored snapshot too.
          // A timed-out write may still finish. Do not unlock or let its late
          // completion overwrite the restoration: enqueue after it settles.
          const restored = (writing || Promise.resolve()).catch(() => {}).then(async () => {
            state.save(); await state.flush();
          });
          try { await boundedFlush(restored); } catch {
            recoveryUncertain = true;
            markHumanProjectGrantRecovery(state, principalId);
            const release = finishUpdate!;
            finishUpdate = undefined;
            reconcileGrantRestore(state, restored, release);
          }
          throw error;
        }
        if (policyChanged) await auth.recordActivity({
          userId: actor.id, userLogin: actorLogin, action: includeFuture ? 'grant-future-projects' : 'revoke-future-projects',
          targetType: 'user', targetId: user.id, ip: req.ip || null,
          summary: `${includeFuture ? '开启' : '关闭'}账号 ${user.username || user.githubLogin} 的未来项目自动授权`,
        });
        for (const [action, projectIds] of [['grant-project', added], ['revoke-project', removed.map(g => g.projectId)]] as const) {
          for (const projectId of projectIds) await auth.recordActivity({
            userId: actor.id, userLogin: actorLogin, action, targetType: 'user', targetId: user.id,
            summary: `${action === 'grant-project' ? '授权' : '撤销'}账号 ${user.username || user.githubLogin} 的项目 ${state.getProject(projectId)?.name || projectId}`,
            ip: req.ip || null,
          });
        }
      }
      const active = new Set(current().map(g => g.projectId));
      if (previewRequest !== undefined) {
        res.set('Cache-Control', 'private, no-store').json({ projectId: req.params.projectId, state: 'ready' }); return;
      }
      res.json({ userId: user.id, allProjects: user.isSystemOwner,
        canGrantFutureProjects: isHumanSystemOwner(req),
        includeFutureProjects: Boolean(state.getPrincipal(principalId)?.futureProjectGrant),
        projects: state.getProjects().filter(supportsHumanProjectGrant).filter(p => !allowed || allowed.has(p.id)).map(p => ({
        id: p.id, name: p.aliasName || p.name, repository: p.gitRepoUrl,
        previouslyAuthorized: state.getProjectGrants().some(g => g.principalId === humanPrincipalId(user.id) && g.projectId === p.id),
        authorized: user.isSystemOwner || active.has(p.id),
      })) });
    } catch (err) {
      if (finishUpdate) {
        if (!await finishUpdate()) recoveryUncertain = true;
        finishUpdate = undefined;
      }
      console.error('[user-project-access] update failed:', err instanceof Error ? err.message : 'unknown');
      res.status(500).json({ error: durable
        ? cleanupPending
          ? '项目授权已保存，但恢复记录尚未清理，访问暂时关闭；重启可能恢复原授权。请恢复存储后刷新核对。'
          : '项目授权已保存，但后续处理失败，请刷新确认当前授权。'
        : recoveryUncertain
          ? '授权存储发生故障，内存修改已回退，但持久化状态无法确认。请恢复存储后核对授权再重试。'
        : req.method !== 'GET'
            ? '项目授权保存失败，本次修改未生效，请刷新后重试。'
            : '项目授权读取失败，请刷新后重试。' });
    } finally {
      await finishUpdate?.();
    }
  };
  router.get('/auth/users/:id/projects', handle);
  router.put('/auth/users/:id/projects', handle);
  router.post('/auth/users/:id/projects/:projectId', handle);
  return router;
}
