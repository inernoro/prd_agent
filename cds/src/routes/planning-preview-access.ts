import { createHash } from 'node:crypto';
import express, { type Request, type Router } from 'express';
import type { CdsUser } from '../domain/auth.js';
import { isAuthenticatedHuman, isHumanSystemOwner } from '../services/human-auth.js';
import { previewReturnPath, type PlanningPreviewAccess, type PreviewAccessClient, type PreviewAccessPerson } from '../services/planning-preview-access.js';
import { planningText, PlanningError } from '../services/engineering-planning-input.js';

export function normalizedPreviewAccessPath(value: unknown): string | undefined {
  const path = String(value ?? '').split('?')[0].replace(/^\/_cds\/api\//i, '/api/').replace(/\/+$/, '');
  if (/^\/preview\/authorize$|^\/preview-access$/i.test(path)) return path.toLowerCase();
  if (/^\/api\/auth\/(?:preview\/(?:token|access|requests|notices)|sso\/(?:start|exchange))$/i.test(path)) return path.toLowerCase();
  if (/^\/api\/auth\/preview\/approvers\/[^/]+$/i.test(path)) return '/api/auth/preview/approvers/:projectId';
  if (/^\/api\/auth\/users\/[^/]+\/projects\/[^/]+$/i.test(path)) return '/api/auth/users/:id/projects/:projectId';
  if (/^\/api\/projects\/[^/]+\/planning\/preview\/[^/]+$/i.test(path)) return '/api/projects/:projectId/planning/preview/:number';
  return undefined;
}

export function previewAccessPerson(req: Request): PreviewAccessPerson | undefined {
  const request = req as Request & { cdsUser?: CdsUser; cdsProjectKey?: unknown; cdsPrincipal?: unknown; cdsAccess?: unknown; _aiSession?: unknown };
  const user = request.cdsUser;
  if (!user || !isAuthenticatedHuman(req) || user.id === 'anonymous' || user.status !== 'active'
    || user.authProvider === 'sso' || request.cdsProjectKey || request.cdsPrincipal || request.cdsAccess || request._aiSession) return undefined;
  return { id: user.id, username: user.username || user.githubLogin, name: user.name || user.username || user.githubLogin, owner: isHumanSystemOwner(req) };
}

export function createPreviewTokenRouter(service: PlanningPreviewAccess): Router {
  const router = express.Router();
  router.post('/api/auth/preview/token', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    try {
      const result = await service.consume(req.body ?? {});
      if (result) return res.json({ success: true, data: result });
      res.status(401).json({ success: false, error: { message: '预览进入票据无效、已使用或已过期' } });
    } catch {
      res.status(503).json({ success: false, error: { message: '暂时无法核对预览访问权限' } });
    }
  });
  return router;
}

// Pin the identity and destination reviewed on the CDS page across account or route changes.
// This is only a stale-form check. The live site and personal session are required on every request.
function accessReview(client: PreviewAccessClient | { projectId: string; branchId: string; origin: string }, person: PreviewAccessPerson) {
  return createHash('sha256').update(JSON.stringify([client.projectId, client.branchId, client.origin, person.id])).digest('hex');
}

function personalSession(req: Request) {
  return Boolean((req as Request & { cdsSession?: unknown }).cdsSession);
}

export function createPlanningPreviewAccessRouter(
  service: PlanningPreviewAccess, projectIds: () => string[], decisionLink: (client: PreviewAccessClient) => Promise<string | undefined>,
  directory?: { projects: () => Array<{ id: string; name: string }>; members: (projectId: string) => Promise<Array<{ id: string; name: string }>> },
): Router {
  const router = express.Router();
  router.get('/preview/authorize', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const person = previewAccessPerson(req);
    if (!person) return res.redirect(303, '/login?redirect=' + encodeURIComponent(req.originalUrl));
    try {
      const client = await service.client(req.query.client_id);
      if (!client || req.query.redirect_uri !== client.callback) return res.status(404).send('预览链接已失效或预览未开通 CDS 登录');
      const path = previewReturnPath(req.query.return_to ?? client.path);
      if (!path) return res.status(400).send('预览入口不在允许的路径内');
      const destination = await service.issue(client, person, req.query.state, req.query.redirect_uri);
      if (destination) return res.redirect(303, destination);
      res.redirect(303, '/preview-access?' + new URLSearchParams({ client: client.id, path }).toString());
    } catch { res.status(503).send('暂时无法核对预览访问权限'); }
  });
  router.get('/api/auth/preview/access', async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    const person = previewAccessPerson(req);
    if (!person) return res.status(401).json({ message: '请先登录 CDS' });
    try {
      const request = req.query.request === undefined ? undefined : await service.findRequest(projectIds(), req.query.request, person);
      if (req.query.request !== undefined && !request) return res.status(404).json({ message: '没有可访问的预览申请' });
      const client = await service.accessTarget(request?.clientId ?? req.query.client);
      if (client && 'deniedUserIds' in client) {
        if (!personalSession(req)) return res.json({ state: 'personal' });
        if (client.deniedUserIds.includes(person.id)) return res.status(403).json({ message: '此账号无法申请该预览，请联系项目管理员。' });
      }
      if (!client) return res.status(404).json({ message: '预览链接已失效' });
      if (request && (request.projectId !== client.projectId || request.branchId !== client.branchId)) {
        return res.status(404).json({ message: '预览链接已失效' });
      }
      const path = previewReturnPath(request ? request.returnPath ?? client.path : req.query.path ?? client.path);
      if (!path) return res.status(400).json({ message: '预览路径无效' });
      const allowed = await service.allowed(person, client.projectId);
      const pending = allowed ? undefined : request ?? (await service.requests(client.projectId))
        .find(row => row.clientId === client.id && row.branchId === client.branchId && row.subject === person.id);
      const hosted = 'deniedUserIds' in client;
      const startUrl = new URL(hosted ? '/' : '/api/auth/sso/start', client.origin);
      if (!hosted) startUrl.searchParams.set('redirect', path);
      const decisionUrl = allowed && !hosted ? await decisionLink(client).catch(() => undefined) : undefined;
      const approver = allowed ? undefined : (await service.approver(client.projectId))?.name ?? 'CDS 系统所有者';
      res.json({ project: client.projectName, branch: client.branchName, pullRequest: client.pullRequest,
        ...(hosted ? { review: accessReview(client, person), applicant: person.username } : {}),
        state: allowed ? 'ready' : pending ? 'requested' : 'forbidden',
        ...(approver ? { approver } : {}),
        ...(pending ? { requestedAt: pending.createdAt } : {}),
        ...(allowed ? { startUrl: startUrl.href, decisionUrl } : {}) });
    } catch { res.status(503).json({ message: '暂时无法读取预览访问权限' }); }
  });
  router.post('/api/auth/preview/access', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const person = previewAccessPerson(req);
    if (!person) return res.status(401).json({ message: '请先登录 CDS' });
    if (req.headers['sec-fetch-site'] === 'cross-site' || !req.is('application/json')) return res.status(403).json({ message: '请在 CDS 页面发起申请' });
    try {
      const client = await service.accessTarget(req.body?.client);
      if (client && 'deniedUserIds' in client) {
        const site = req.headers['sec-fetch-site'];
        if (!personalSession(req) || client.deniedUserIds.includes(person.id) || (site && site !== 'same-origin')) {
          return res.status(403).json({ message: '请在 CDS 使用个人账号申请访问。' });
        }
        if (req.body?.review !== accessReview(client, person)) {
          return res.status(409).json({ message: '账号或预览已变更，请刷新后重新核对。' });
        }
      }
      if (!client) return res.status(404).json({ message: '预览链接已失效' });
      const path = previewReturnPath(req.body?.path ?? client.path);
      if (!path) return res.status(400).json({ message: '预览路径无效' });
      const value = req.body?.note;
      const note = value === undefined || typeof value === 'string' && !value.trim() ? '' : planningText(value, '申请说明', 300);
      const request = await service.request(client, person, note, path);
      res.status(request ? 201 : 200).json(request ? { state: 'requested', id: request.id } : { state: 'ready' });
    } catch (error) {
      res.status(error instanceof PlanningError ? error.status : 503).json({ message: error instanceof PlanningError ? error.message : '暂时无法保存申请' });
    }
  });
  router.get('/api/auth/preview/notices', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const person = previewAccessPerson(req);
    if (!person) return res.status(401).json({ message: '请先登录 CDS' });
    try {
      const notices = await service.notices(projectIds(), person);
      res.locals.cdsSkipHttpLog = true;
      res.json(notices);
    }
    catch { res.status(503).json({ message: '暂时无法读取预览访问通知' }); }
  });
  router.get('/api/auth/preview/requests', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const person = previewAccessPerson(req);
    if (!person) return res.status(403).json({ message: '请用有审批权限的 CDS 账号登录' });
    try {
      const rows = await service.visibleRequests(projectIds(), person);
      if (!rows) return res.status(403).json({ message: '请由项目审批人处理访问申请' });
      const requests = await Promise.all(rows.map(async ({ returnPath: _returnPath, ...row }) => ({ ...row,
        state: await service.allowed({ id: row.subject, username: row.name, name: row.name, owner: false }, row.projectId) ? 'ready' : 'requested',
      })));
      res.json({ requests, ...(person.owner && directory ? { projects: directory.projects() } : {}) });
    } catch { res.status(503).json({ message: '暂时无法读取预览访问申请' }); }
  });
  router.get('/api/auth/preview/approvers/:projectId', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!directory || !previewAccessPerson(req)?.owner) return res.status(403).json({ message: '请由 CDS 系统所有者配置预览审批人' });
    const { projectId } = req.params;
    if (!directory.projects().some(project => project.id === projectId)) return res.status(404).json({ message: '没有可配置的预览项目' });
    try {
      const [approver, members] = await Promise.all([service.approver(projectId), directory.members(projectId)]);
      res.json({ userId: approver?.id ?? null, members });
    } catch { res.status(503).json({ message: '暂时无法读取项目审批人' }); }
  });
  router.put('/api/auth/preview/approvers/:projectId', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!directory || !previewAccessPerson(req)?.owner || req.headers['sec-fetch-site'] === 'cross-site' || !req.is('application/json')) {
      return res.status(403).json({ message: '请由 CDS 系统所有者在 CDS 页面配置预览审批人' });
    }
    const { projectId } = req.params;
    if (!directory.projects().some(project => project.id === projectId)) return res.status(404).json({ message: '没有可配置的预览项目' });
    const userId: unknown = req.body?.userId;
    if (userId !== null && (typeof userId !== 'string' || !userId || userId.length > 160)) {
      return res.status(400).json({ message: '请选择有此项目权限的账号' });
    }
    try {
      if (!await service.setApprover(projectId, userId)) return res.status(400).json({ message: '请选择有此项目权限的活跃账号' });
      res.json({ userId });
    } catch { res.status(503).json({ message: '暂时无法保存项目审批人' }); }
  });
  return router;
}
