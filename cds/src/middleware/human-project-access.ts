import type { Request, Response, NextFunction } from 'express';
import type { StateService } from '../services/state.js';
import { ACCOUNT_NOTIFICATION_SCOPE } from '../services/key-notification-routing.js';
import { canHumanAccessProject, isScopedHuman, humanPrincipalId, isHumanProjectGrantUpdatePending, logPayloadForHumanView, memberDeviceScope } from '../services/human-project-access.js';
import { resolveJointBoardProjectIds } from '../services/engineering-planning-access.js';
import { trustedClusterIdentity } from '../services/cluster-identity-context.js';

/** Members enter only project-scoped product routes. Unknown/system routes fail closed. */
export function createHumanProjectAccessMiddleware(state: StateService, designTaskProject?: (id: string) => string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // An existing project with a wrong repository still contains live data.
    // In this case only serve routes with bounded project reads and writes,
    // including for otherwise unscoped callers. Deleted projects have no data.
    const quarantine = trustedClusterIdentity(req)?.unavailableProjects?.some(p => p.reason === 'repository_mismatch');
    if ((!isScopedHuman(req) && !quarantine) || !/^\/api\//i.test(req.path)) { next(); return; }
    // Every admitted member path can fail before its success projection runs.
    // Reuse the same masker at the error boundary; owner/machine requests and
    // successful JSON remain unchanged, and no new secret syntax is introduced.
    const sendJson = res.json.bind(res);
    res.json = ((body: unknown) => sendJson(res.statusCode >= 400
      ? logPayloadForHumanView(req, body) : body)) as Response['json'];
    res.locals.cdsScopedHuman = true;
    res.locals.cdsHumanRequest = req;
    const path = req.path.replace(/\/+$/, '').toLowerCase();
    const method = req.method.toUpperCase();
    const device = memberDeviceScope(req);
    // Only the exact member read proceeds. The report router verifies the live account and origin.
    if (!device && !quarantine && req.method === 'GET' && req.path === '/api/improvements') { next(); return; }
    if (device && method === 'GET' && path === '/api/credentials/self-check') { next(); return; }
    const deny = () => res.status(403).json({
      error: 'human_project_forbidden',
      message: '你没有此项目或系统操作的权限，请联系系统管理员分配项目授权。',
    });
    if ((method === 'GET' && ['/api/me', '/api/auth/status', '/api/auth/activity', '/api/auth/design/notices'].includes(path))
      || (method === 'GET' && path === '/api/access-requests' && req.query.queue === 'mine')
      || (method === 'GET' && path === '/api/cds-events' && req.query.scope === ACCOUNT_NOTIFICATION_SCOPE)
      || (method === 'POST' && path === '/api/client-performance')
      || (method === 'POST' && !device && !quarantine && req.path === '/api/healing/observations')
      || (method === 'POST' && ['/api/auth/logout', '/api/logout', '/api/auth/change-password', '/api/auth/sso/logout'].includes(path))) {
      next(); return;
    }
    const user = (req as Request & { cdsUser?: { id: string } }).cdsUser;
    if (user && isHumanProjectGrantUpdatePending(state, humanPrincipalId(user.id))) {
      res.status(409).json({ error: '项目授权正在保存，请稍后刷新再试。' }); return;
    }
    // Preserve case of identifiers and decode exactly once, as Express does.
    let segments: string[];
    try { segments = req.path.replace(/\/+$/, '').split('/').slice(2).map(decodeURIComponent); }
    catch { res.status(400).json({ error: '项目地址无效，请重新从项目列表进入。' }); return; }
    const [kind, id, action] = segments;
    // The personal device router verifies the local human session and exact ownership.
    if (!device && !quarantine && !trustedClusterIdentity(req) && (
      (method === 'GET' && path === '/api/me/devices') ||
      (method === 'POST' && /^\/api\/me\/devices\/uc_[a-f0-9]{12,24}\/revoke$/.test(path))
    )) { next(); return; }
    if (device && !quarantine && method === 'POST' && path === '/api/identity-connections'
        && req.body?.extendCollaboration === true) { next(); return; }
    // The device route resolves the repository and the member's existing grant from its one-time request.
    if (method === 'POST' && /^\/api\/identity\/connections\/ic_[a-f0-9]{24}\/self-confirm$/.test(path)) {
      next(); return;
    }
    if (path === '/api/auth/preview/access' && (method === 'GET' || method === 'POST')) { next(); return; }
    // Review handlers resolve task/report ownership after their bounded upload parser.
    // They apply canHumanAccessProject to every read, mutation and report body.
    if (kind?.toLowerCase() === 'code-reviews') { next(); return; }
    // 接口快慢按成员能看的项目过滤；改标准由路由限定系统所有者。
    if (!device && !quarantine && path === '/api/speed' && method === 'GET'
      && (req.query.project === undefined || (typeof req.query.project === 'string'))) { next(); return; }
    const checkProject = (value: unknown): boolean => {
      if (typeof value !== 'string' || !value) return false;
      const project = state.getProject(value);
      if (!project || !canHumanAccessProject(req, state, project.id)) return false;
      return true;
    };
    // The account router verifies system administrator access or a specific preview approval.
    if (kind === 'auth' && id === 'users' && segments.length === 4 && segments[3] === 'projects'
      && (method === 'GET' || method === 'PUT')) { next(); return; }
    if (kind === 'auth' && id === 'users' && segments.length === 5 && segments[3] === 'projects'
      && method === 'POST' && typeof req.body?.previewRequestId === 'string' && checkProject(segments[4])) {
      next(); return;
    }
    const guardStream = (projectId: string): void => {
      const write = res.write.bind(res);
      res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
        if (!canHumanAccessProject(req, state, projectId)) { res.end(); return false; }
        return write(chunk as string, encoding as BufferEncoding, callback as (error: Error | null | undefined) => void);
      }) as Response['write'];
    };
    const isGlobalDraftMcp = kind?.toLowerCase() === 'design' && id?.toLowerCase() === 'mcp' && method === 'POST';
    const isDesignBoardSubpath =
      isGlobalDraftMcp || (
        kind?.toLowerCase() === 'projects' &&
        Boolean(id) &&
        action?.toLowerCase() === 'design' &&
        /^(boards|boards-mcp|drafts|drafts-mcp|mcp)$/i.test(segments[3] ?? '')
      );
    const checkBoardOrJointProject = (value: unknown): boolean => {
      if (checkProject(value)) return true;
      if (quarantine || device || typeof value !== 'string' || !value) return false;
      const target = state.getProject(value);
      if (!target || target.mirror) return false;
      return resolveJointBoardProjectIds(state, target.id).some(pid => checkProject(pid));
    };
    // Every explicit source/destination must be authorized, including body/query overrides.
    for (const value of [req.query.project, req.query.projectId, req.body?.projectId, req.body?.sourceProjectId, req.body?.targetProjectId]) {
      if (isGlobalDraftMcp && typeof value === 'string' && value.trim() === '') continue;
      if (value !== undefined && !(isDesignBoardSubpath ? checkBoardOrJointProject(value) : checkProject(value))) {
        deny();
        return;
      }
    }
    for (const value of [req.body?.sourceBranchId, req.body?.targetBranchId]) {
      if (value === undefined) continue;
      const source = typeof value === 'string' ? state.getBranch(value) : undefined;
      if (!source || !checkProject(source.projectId || 'default')) { deny(); return; }
    }
    if (method === 'GET' && kind === 'acceptance' && id === 'tasks' && segments.length === 3 && action) {
      if (checkProject(designTaskProject?.(action))) next();
      else deny();
      return;
    }
    if (method === 'GET' && /^\/api\/dts\/(?:capabilities|connections|policies|runs(?:\/[^/]+)?)$/.test(path)) {
      if (!checkProject(req.query.projectId)) { deny(); return; }
      next(); return;
    }
    if (kind?.toLowerCase() === 'config' && method === 'GET' && !id) { next(); return; }
    if (kind?.toLowerCase() === 'deployment-runs' && method === 'GET') {
      if (!id) {
        if (!checkProject(req.query.project || req.query.projectId)) { deny(); return; }
      } else {
        const run = state.getDeploymentRun(id);
        if (!run || !checkProject(run.projectId)
          || (action && !/^(stream|diagnosis)$/i.test(action))) { deny(); return; }
        guardStream(run.projectId);
      }
      next(); return;
    }
    // Allow only the project projection and the existing sandbox reader. The
    // full reports/uptime/schedules APIs include owner-only fields and actions.
    if (!device && method === 'GET' && kind === 'projects' && action === 'activity' && segments.length === 4
      && ['release-center', 'task-schedule', 'reports', 'status', 'improvements'].includes(segments[3]) && checkProject(id)) {
      next(); return;
    }
    if (!device && method === 'GET' && kind === 'reports' && action === 'raw' && segments.length === 3) {
      const report = state.getAcceptanceReport(id);
      if (report && report.reportType !== 'code-review' && report.projectId && checkProject(report.projectId)) { next(); return; }
      deny(); return;
    }
    if (kind === 'releases' && id === 'approval-inbox' && method === 'GET' && segments.length === 2) {
      const target = typeof req.query.targetId === 'string' ? state.getReleaseTarget(req.query.targetId) : undefined;
      if (!target || target.projectId !== req.query.projectId || !checkProject(target.projectId)) { deny(); return; }
      next(); return;
    }
    if (kind === 'releases' && id === 'authorizations' && segments[2]) {
      const detail = method === 'GET' && segments.length === 3;
      const decision = method === 'POST' && segments.length === 4 && ['approve', 'reject', 'recheck'].includes(segments[3]);
      const record = detail || decision ? state.getReleaseGovernance().authorizations[segments[2]] : undefined;
      if (!record || !checkProject(record.projectId)) { deny(); return; }
      next(); return;
    }
    if (kind?.toLowerCase() === 'design' && id?.toLowerCase() === 'mcp' && method === 'POST') {
      const targetProj =
        (typeof req.query.projectId === 'string' && req.query.projectId.trim())
        || (typeof req.query.project === 'string' && req.query.project.trim())
        || (req.get('x-cds-project-id') ?? '').trim();
      if (!targetProj || checkBoardOrJointProject(targetProj)) { next(); return; }
      deny(); return;
    }
    if (kind?.toLowerCase() === 'projects') {
      if (action?.toLowerCase() === 'planning') {
        // The planning router checks command permissions as well as project membership.
        const tail = segments.slice(3);
        const read = method === 'GET' && (tail.length === 0
          || (tail.length === 1 && /^(capabilities|decisions|changes|debts|stats|duplicates|checkup)$/i.test(tail[0]))
          || (tail.length === 2 && /^(debts|preview|evidence)$/i.test(tail[0])));
        const command = method === 'POST' && ((tail.length === 1 && /^(commands|import-preview)$/i.test(tail[0]))
          || (tail.length === 2 && /^checkup$/i.test(tail[0]) && /^read$/i.test(tail[1])));
        const confirmation = !device && method === 'POST' && tail.length === 2
          && /^decision-confirmations$/i.test(tail[0]) && /^(review|confirm)$/i.test(tail[1]);
        if ((read || command || confirmation) && checkProject(id)) { next(); return; }
        res.status(404).json({ error: 'not_found', message: '没有可访问的工程规划项目' }); return;
      }
      if (action?.toLowerCase() === 'design') {
        const tail = segments.slice(3);
        const isBoardTail =
          (method === 'POST' && tail.length === 1 && /^((?:boards|drafts)-mcp|mcp)$/i.test(tail[0]))
          || (tail.length >= 1 && /^(boards|drafts)$/i.test(tail[0]) && (
            (tail.length === 1 && (method === 'GET' || method === 'HEAD' || method === 'POST'))
            || (tail.length === 2 && /^map-import$/i.test(tail[1]) && method === 'POST')
            || (tail.length === 2 && !/^map-import$/i.test(tail[1]) && (method === 'GET' || method === 'HEAD' || method === 'PUT' || method === 'DELETE'))
            || (tail.length === 3 && /^export$/i.test(tail[2]) && (method === 'GET' || method === 'HEAD'))
            || (tail.length === 3 && /^merge$/i.test(tail[2]) && method === 'POST')
            || (tail.length === 3 && /^(versions|sheets)$/i.test(tail[2]) && (method === 'GET' || method === 'HEAD' || method === 'POST'))
            || (tail.length === 3 && /^frames$/i.test(tail[2]) && (method === 'POST' || method === 'PUT'))
            || (tail.length === 3 && /^(shares|notes)$/i.test(tail[2]) && method === 'POST')
            || (tail.length === 4 && /^sheets$/i.test(tail[2]) && (method === 'PUT' || method === 'DELETE'))
            || (tail.length === 4 && /^(frames|shares|notes|edges)$/i.test(tail[2]) && method === 'DELETE')
            || (tail.length === 5 && /^frames$/i.test(tail[2]) && /^decide$/i.test(tail[4]) && method === 'POST')
            || (tail.length === 5 && /^versions$/i.test(tail[2]) && /^rollback$/i.test(tail[4]) && method === 'POST')
          ));
        if (isBoardTail && checkBoardOrJointProject(id)) { next(); return; }
        const read = (method === 'GET' || method === 'HEAD') && (tail.length === 0
          || (tail.length === 1 && /^(reviewers|intake|installed)$/i.test(tail[0]))
          || (tail.length === 2 && /^artifacts$/i.test(tail[0])));
        const write = method === 'POST' && ((tail.length === 1 && /^(commands|packages|feedback|viewed)$/i.test(tail[0]))
          || (tail.length === 2 && /^(feedback\/attachments|handoff\/check)$/i.test(tail.join('/')))
          || (tail.length === 3 && /^shares$/i.test(tail[0]) && /^handoff$/i.test(tail[2])));
        if ((read || write) && checkProject(id)) { next(); return; }
        res.status(404).json({ error: 'design_not_found', message: '没有可访问的设计项目' }); return;
      }
      if (!id && method === 'GET') { next(); return; }
      if (!device && !quarantine && action?.toLowerCase() === 'speed' && segments.length === 4 && checkProject(id)
        && ((method === 'GET' && /^(endpoint|report)$/i.test(segments[3])) || (method === 'PUT' && /^kind$/i.test(segments[3])))) { next(); return; }
      // Credentials and cross-project migration remain system-owner actions.
      if (!id || /^(agent-keys|migration|migrate|github)$/i.test(action || '') || !checkProject(id)) { deny(); return; }
      // Project settings/creation/deletion require the owner; members operate its branches.
      if (method !== 'GET') { deny(); return; }
      // Raw compose, storage, status-page tokens and Agent/system read routes
      // can contain credentials even for an otherwise authorized project.
      if (action && !/^(preview-mode|branch-groups)$/i.test(action) && !(device && action === 'access-status')) {
        deny(); return;
      }
      next(); return;
    }
    if (kind?.toLowerCase() === 'branches') {
      if ((!id || id.toLowerCase() === 'stream') && method === 'GET') {
        if ((req.query.live === 'true' || req.query.live === '1') && !req.query.project) { deny(); return; }
        next(); return;
      }
      if (!id && method === 'POST' && typeof req.body?.projectId === 'string') { next(); return; }
      const branch = id ? state.getBranch(id) : undefined;
      if (!branch || !checkProject(branch.projectId || 'default')) { deny(); return; }
      const isBuildRequest = method === 'POST' && /^(deploy|force-rebuild)$/i.test(action || '');
      if (isBuildRequest && (req.query.force === '1' || req.query.force === 'true')) { deny(); return; }
      if (isBuildRequest && state.getProject(branch.projectId || 'default')?.paused === true) {
        res.status(423).json({ error: 'project_paused', message: '项目已被系统管理员暂停，不能部署。请联系所有者恢复项目后重试。' });
        return;
      }
      if (action === 'copy-config-from') {
        const source = state.getBranch(segments[3]);
        if (!source || !checkProject(source.projectId || 'default')) { deny(); return; }
      }
      // Machine credentials cannot be minted by a member to outlive revoked human access.
      if (/agent-key|credential/i.test(action || '') || /^(container-env|container-exec)$/i.test(action || '')) { deny(); return; }
      // Live Docker chunks and historical archives may contain owner-unmasked
      // credentials. Keep these raw read paths owner-only; masked snapshots remain available.
      if (/^(container-logs-stream|container-log-archives)$/i.test(action || '')) { deny(); return; }
      if (req.query.unmask === '1' || req.query.unmask === 'true') { deny(); return; }
      // Grants do not allow arbitrary container commands, global domain claims or secrets edits.
      const branchWrite = (!action && (method === 'PATCH' || method === 'DELETE'))
        || (method === 'POST' && /^(pull|deploy|stop|restart|smoke|container-logs|checkout|unpin|reset|force-rebuild|verify-runtime)$/i.test(action || ''));
      // These existing console reads use POST for their query body. Their route
      // normalizers enforce read-only statements; all write/init routes stay denied.
      const resourceRead = method === 'POST' && action === 'resources' && segments[4] === 'data'
        && ((segments.length === 6 && (segments[5] === 'query' || (!device && segments[5] === 'sqlserver-read')))
          || (segments.length === 7 && segments[5] === 'mongo' && segments[6] === 'command'));
      if (method !== 'GET' && !branchWrite && !resourceRead) { deny(); return; }
      // A stream may stay open through revocation. Recheck before every chunk,
      // so log/deploy streams cannot keep sending previously authorized data.
      guardStream(branch.projectId || 'default');
      next(); return;
    }
    if (kind?.toLowerCase() === 'build-profiles' && method === 'GET' && !id) { next(); return; }
    if (kind?.toLowerCase() === 'remote-branches' && method === 'GET' && typeof req.query.project === 'string') { next(); return; }
    deny();
  };
}
