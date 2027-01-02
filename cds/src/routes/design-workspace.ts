import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { AcceptanceError } from '../services/acceptance-tasks.js';
import { designId, designPackageLimit, invalidDesign } from '../services/design-package.js';
import { DesignAcceptanceGateError } from '../services/design-publication-gate.js';
import { decorateDesignPrototype, designPrototypeCsp } from '../services/design-prototype.js';
import type { DesignShareHandoffConfig } from '../services/design-share-handoff.js';
import { DesignBoardService, type DesignBoardExportFormat } from '../services/design-board.js';
import { DesignBoardMapImportService } from '../services/design-board-map-import.js';
import { handleDesignBoardMcpRpc } from '../services/design-board-mcp.js';
import type { DesignActor, DesignLibraryTimings, DesignWorkspaceRead, DesignWorkspaceService } from '../services/design-workspace.js';
import { PlanningError, planningId, rejectPlanning } from '../services/engineering-planning-input.js';
import type { ServerEventLogSink } from '../services/server-event-log-store.js';
import { archiveReceipt } from '../shared/design-archive.js';
import type { DesignReviewer } from '../shared/design-workspace.js';

const route = '/projects/:projectId/design';
const readVersion = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
const normalize = /^(?:\/_cds)?\/api\/projects\/[^/]+\/design(?:\/(packages|commands|frameworks\/publish|handoff\/check|acceptance\/recheck|feedback(?:\/attachments)?|reviewers|intake|diff|installed|viewed|artifacts\/[^/]+|shares\/[^/]+\/handoff|(?:boards|drafts)-mcp|mcp|(?:boards|drafts)\/map-import|(?:boards|drafts)(?:\/[^/]+(?:\/(?:merge|fidelity-check|cover|sheets(?:\/[^/]+)?|notes(?:\/[^/]+)?|edges\/[^/]+|frames(?:\/[^/]+(?:\/decide)?)?|versions(?:\/[^/]+\/rollback)?|export|shares(?:\/[^/]+)?))?)?))?\/?$/i;
export function normalizedDesignPath(value: unknown): string | undefined {
  const path = String(value ?? '').split('?')[0];
  if (/^(?:\/_cds)?\/api\/auth\/design\/notices\/?$/i.test(path)) return '/api/auth/design/notices';
  if (/^(?:\/_cds)?\/api\/design\/mcp\/?$/i.test(path)) return '/api/projects/:projectId/design/boards-mcp';
  if (/^(?:\/_cds)?\/api\/public\/design-boards\/[^/]+\/?$/i.test(path)) return '/api/public/design-boards/:token';
  if (/^(?:\/_cds)?\/b\/[^/]+\/?$/i.test(path)) return '/b/:token';
  const match = path.match(normalize);
  if (!match) return undefined;
  const canonicalTail = (match[1] ?? '')
    .replace(/^drafts(?=-mcp|\/|$)/i, 'boards')
    .replace(/^mcp$/i, 'boards-mcp');
  if (/^boards\/map-import$/i.test(canonicalTail)) {
    return '/api/projects/:projectId/design/boards/map-import';
  }
  return '/api/projects/:projectId/design' + (canonicalTail ? '/' + canonicalTail.toLowerCase().replace(/^artifacts\/.+$/, 'artifacts/:artifactId')
    .replace(/^shares\/[^/]+\/handoff$/, 'shares/:preparationId/handoff')
    .replace(/^boards\/[^/]+\/merge$/, 'boards/:boardId/merge')
    .replace(/^boards\/[^/]+\/fidelity-check$/, 'boards/:boardId/fidelity-check')
    .replace(/^boards\/[^/]+\/sheets\/[^/]+$/, 'boards/:boardId/sheets/:sheetId')
    .replace(/^boards\/[^/]+\/sheets$/, 'boards/:boardId/sheets')
    .replace(/^boards\/[^/]+\/notes\/[^/]+$/, 'boards/:boardId/notes/:noteId')
    .replace(/^boards\/[^/]+\/notes$/, 'boards/:boardId/notes')
    .replace(/^boards\/[^/]+\/edges\/[^/]+$/, 'boards/:boardId/edges/:edgeId')
    .replace(/^boards\/[^/]+\/frames\/[^/]+\/decide$/, 'boards/:boardId/frames/:frameId/decide')
    .replace(/^boards\/[^/]+\/frames\/[^/]+$/, 'boards/:boardId/frames/:frameId')
    .replace(/^boards\/[^/]+\/frames$/, 'boards/:boardId/frames')
    .replace(/^boards\/[^/]+\/versions\/[^/]+\/rollback$/, 'boards/:boardId/versions/:version/rollback')
    .replace(/^boards\/[^/]+\/versions$/, 'boards/:boardId/versions')
    .replace(/^boards\/[^/]+\/shares\/[^/]+$/, 'boards/:boardId/shares/:shareId')
    .replace(/^boards\/[^/]+\/shares$/, 'boards/:boardId/shares')
    .replace(/^boards\/[^/]+\/cover$/, 'boards/:boardId/cover')
    .replace(/^boards\/[^/]+\/export$/, 'boards/:boardId/export')
    .replace(/^boards\/[^/]+$/, 'boards/:boardId') : '');
}

export function createDesignWorkspaceRouter(deps: {
  service: DesignWorkspaceService;
  boards?: DesignBoardService;
  mapImport?: DesignBoardMapImportService;
  serverEventLogStore?: ServerEventLogSink | null;
  knownProjects?: () => string[];
  resolveProjectId?: (selector: string) => string | undefined;
  resolveAccess: (req: Request, projectId: string) => DesignActor | null | Promise<DesignActor | null>;
  reviewCandidates?: (projectId: string) => Promise<DesignReviewer[]>;
  mapShareHandoff?: () => DesignShareHandoffConfig | undefined;
}): Router {
  const router = express.Router();
  router.use((req, _res, next) => {
    if (/^\/projects\/[^/]+\/design\/(?:drafts(?:-mcp|\/|$|\?)|mcp(?:\/|$|\?))/i.test(req.url)) {
      req.url = req.url
        .replace(/^(\/projects\/[^/]+\/design\/)drafts(-mcp|\/|$|\?)/i, '$1boards$2')
        .replace(/^(\/projects\/[^/]+\/design\/)mcp(\/|$|\?)/i, '$1boards-mcp$2');
    }
    next();
  });
  const boardService = deps.boards ?? new DesignBoardService(undefined, {
    readDesigns: (projectId, actor) => deps.service.designEntries(projectId, actor),
    allowedAgentFolders: (projectId, actor) => deps.service.allowedFoldersForAgent(projectId, actor),
    knownProjects: deps.knownProjects,
    promoteBrief: (projectId, actor, input) => deps.service.promoteBoardFrameBrief(projectId, actor, input),
  });
  const mapImportService = deps.mapImport ?? new DesignBoardMapImportService({
    auditSink: deps.serverEventLogStore,
  });
  function failure(error: unknown, res: Response) {
    if (error instanceof PlanningError || error instanceof AcceptanceError) {
      res.status(error.status).json({ error: error.code, message: error.message,
        ...(error instanceof DesignAcceptanceGateError ? { issues: error.issues } : {}) });
    } else {
      res.status(503).json({ error: 'design_unavailable', message: '设计工作区暂不可用，请使用原请求编号重试' });
    }
  }
  async function authorized(req: Request, res: Response, next: NextFunction) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const selector = planningId(req.params.projectId, 'projectId');
      const projectId = deps.resolveProjectId?.(selector) ?? selector;
      const access = await deps.resolveAccess(req, projectId);
      if (!access?.permissions.includes('read')) return rejectPlanning(404, 'design_not_found', '没有可访问的设计项目');
      const session = req.get('x-cds-design-session');
      const actor = session ? { ...access, controlSession: session } : access;
      res.locals.designAccess = { actor, projectId };
      next();
    } catch (error) { failure(error, res); }
  }
  function handle(run: (req: Request, res: Response, projectId: string, actor: DesignActor) => unknown) {
    return async (req: Request, res: Response) => {
      const { projectId, actor } = res.locals.designAccess as { projectId: string; actor: DesignActor };
      try { await run(req, res, projectId, actor); } catch (error) { failure(error, res); }
    };
  }

  router.get(route, authorized, handle(async (req, res, projectId, actor) => {
    const { view, designId: id, version, fromVersion } = req.query;
    if (view === 'records' && version === undefined && fromVersion === undefined) {
      return res.json(await deps.service.records(projectId, actor, designId(id, '稿件编号'),
        req.query.topic === undefined ? undefined : designId(req.query.topic, '事件')));
    }
    if (view === 'archive' && fromVersion === undefined) {
      const key = designId(id, '稿件编号');
      const n = readVersion(version);
      if (!Number.isSafeInteger(n)) return invalidDesign('请指定已发布的稿件版本');
      const screen = req.query.screenId === undefined ? undefined : designId(req.query.screenId, '画面编号');
      const data = await deps.service.workspace(projectId, actor, { designId: key, version: n, contentOnly: true });
      const entry = data.designs.find(d => d.id === key);
      const selected = entry?.versions.find(v => v.version === n);
      if (!entry || !selected || (screen && !selected.screens.some(s => s.id === screen))) {
        return invalidDesign('请核对档案所属稿件、版本与画面编号');
      }
      return res.json({ ...archiveReceipt(entry, selected, screen), actorId: actor.id });
    }
    if (view === 'control' && version === undefined && fromVersion === undefined) {
      return res.json(await deps.service.controls(projectId, actor, id === undefined ? undefined : designId(id, '稿件编号')));
    }
    if (id === undefined && version === undefined && fromVersion === undefined) {
      if (view === 'inbox') return res.json(await deps.service.feedbackInbox(projectId, actor));
      if (view === 'assignees') return res.json(await deps.service.feedbackAssignees(projectId, actor, true));
    }
    if (view === 'thumbnails' && fromVersion === undefined) {
      res.json(await deps.service.thumbnailStatus(projectId, actor, designId(id, '稿件编号'), readVersion(version)));
      return;
    }
    let projection: DesignWorkspaceRead | undefined;
    if (view === 'summary' && id === undefined && version === undefined && fromVersion === undefined) {
      projection = req.query.projection === 'library' ? { summary: true, library: true,
        ...(req.query.acceptance === 'detail' && { deferAcceptance: true }) } : { summary: true };
    }
    else if ((view === undefined || view === 'content') && id !== undefined) projection = { designId: designId(id, '稿件编号'),
      ...(view === 'content' ? { contentOnly: true } : {}),
      ...(version === undefined ? {} : { version: readVersion(version) }),
      ...(fromVersion === undefined ? {} : { fromVersion: readVersion(fromVersion) }) };
    else if (view !== undefined || version !== undefined || fromVersion !== undefined) return invalidDesign('请指定稿件和需要读取的版本');
    const timing: DesignLibraryTimings | undefined = actor.kind === 'human' && projection && 'library' in projection
      && projection.library ? {} : undefined;
    const data = await deps.service.workspace(projectId, actor, projection, timing);
    if (timing && Object.keys(timing).length) {
      res.append('Server-Timing', Object.entries(timing).map(([name, ms]) => `dw-${name};dur=${ms}`).join(', '));
    }
    res.json(data);
  }));
  router.get(`${route}/intake`, authorized, handle(async (_req, res, projectId, actor) => res.json(await deps.service.intake(projectId, actor))));
  router.get(`${route}/diff`, authorized, handle(async (req, res, projectId, actor) => {
    res.json(await deps.service.diff(projectId, actor, designId(req.query.designId, '稿件编号'), readVersion(req.query.from), readVersion(req.query.to)));
  }));
  router.get(`${route}/installed`, authorized, handle(async (_req, res, projectId, actor) => {
    res.json(await deps.service.installed(projectId, actor));
  }));
  router.post(`${route}/viewed`, authorized, express.json({ limit: '2kb' }),
    handle(async (req, res, projectId, actor) => res.json(await deps.service.viewed(projectId, actor, req.body))));
  router.get(`${route}/reviewers`, authorized, handle(async (_req, res, projectId) => {
    res.json({ projectId, reviewers: await deps.reviewCandidates?.(projectId) ?? [] });
  }));
  router.post(`${route}/packages`, authorized, express.raw({ type: 'application/zip', limit: designPackageLimit, inflate: false }),
    handle(async (req, res, projectId, actor) => {
      const info = await deps.service.publish(projectId, actor, req.query, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/feedback`, authorized, express.json({ limit: '48kb' }),
    handle(async (req, res, projectId, actor) => {
      const receipt = await deps.service.feedback(projectId, actor, req.body);
      res.status(receipt.reused ? 200 : 201).json(receipt);
    }));
  router.post(`${route}/feedback/attachments`, authorized, express.json({ limit: '2.1mb', inflate: false }),
    handle(async (req, res, projectId, actor) => {
      if (req.body?.type !== 'feedback.attach') return invalidDesign('请提交反馈对照图');
      const receipt = await deps.service.feedback(projectId, actor, req.body);
      res.status(receipt.reused ? 200 : 201).json(receipt);
    }));
  router.post(`${route}/commands`, authorized, express.json({ limit: '8mb' }),
    handle(async (req, res, projectId, actor) => {
      if (req.body?.type === 'framework.move') {
        const selector = planningId(req.body?.targetProjectId, 'targetProjectId');
        const targetProjectId = deps.resolveProjectId?.(selector) ?? selector;
        if (deps.knownProjects && !deps.knownProjects().includes(targetProjectId)) {
          return rejectPlanning(404, 'design_not_found', '目标设计项目不存在或无访问权限');
        }
        const targetAccess = await deps.resolveAccess(req, targetProjectId);
        if (!targetAccess?.permissions.includes('read')) {
          return rejectPlanning(404, 'design_not_found', '目标设计项目不存在或无访问权限');
        }
        const session = req.get('x-cds-design-session');
        const targetActor = session ? { ...targetAccess, controlSession: session } : targetAccess;
        const info = await deps.service.moveFramework(projectId, actor, targetProjectId, targetActor, req.body);
        res.status(info.reused ? 200 : 201).json(info);
        return;
      }
      const info = await deps.service.command(projectId, actor, req.body);
      const fromGrp = req.body?.fromGroup ?? req.body?.from;
      const toGrp = req.body?.toGroup ?? req.body?.to;
      const dissGrp = req.body?.group ?? req.body?.name;
      const srcFolder =
        req.body?.type === 'folder.rename'
          ? (typeof fromGrp === 'string' ? fromGrp.trim() : '')
          : req.body?.type === 'folder.dissolve'
            ? (typeof dissGrp === 'string' ? dissGrp.trim() : '')
            : '';
      if (srcFolder) {
        const authoritativeWs = await deps.service.workspace(projectId, actor);
        const aliases = authoritativeWs.libraryOrganization?.folderAliases ?? {};
        const authoritativeTarget = Object.hasOwn(aliases, srcFolder) ? aliases[srcFolder] : srcFolder;
        if (authoritativeTarget !== srcFolder) {
          await boardService.renameGroupAcrossBoards(projectId, actor, srcFolder, authoritativeTarget);
        }
      } else if (
        (req.body?.type === 'team.rename' || req.body?.type === 'team.delete') &&
        typeof req.body?.teamId === 'string' &&
        req.body.teamId.trim()
      ) {
        const cleanTeamId = req.body.teamId.trim();
        const authoritativeWs = await deps.service.workspace(projectId, actor);
        const liveTeam = authoritativeWs.libraryOrganization?.teams?.find(t => t.id === cleanTeamId);
        await boardService.renameOrClearTeamAcrossBoards(
          projectId,
          actor,
          cleanTeamId,
          liveTeam ? liveTeam.label : null,
        );
      }
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/frameworks/publish`, authorized, express.json({ limit: '8mb', inflate: false }),
    handle(async (req, res, projectId, actor) => {
      const info = await deps.service.publishFramework(projectId, actor, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/handoff/check`, authorized, express.json({ limit: '2kb' }),
    handle(async (req, res, projectId, actor) => {
      if (req.body?.type !== 'handoff.check') return invalidDesign('请提交本版稿件的交接检查请求');
      const info = await deps.service.command(projectId, actor, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/acceptance/recheck`, authorized, express.json({ limit: '2kb' }),
    handle(async (req, res, projectId, actor) => {
      if (req.body?.type !== 'acceptance.recheck') return invalidDesign('请提交独立复验请求');
      const info = await deps.service.command(projectId, actor, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/shares/:preparationId/handoff`, authorized, express.json({ limit: '2kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await deps.service.shareHandoff(projectId, actor, designId(req.params.preparationId, '分享准备编号'), req.body,
        deps.mapShareHandoff?.()));
    }));
  router.get(`${route}/boards`, authorized, handle(async (req, res, projectId, actor) => {
    const summary = req.query.view === 'summary';
    const boards = await boardService.list(projectId, actor, { summary });
    res.json({ projectId, boards });
  }));
  router.post(`${route}/boards`, authorized, express.json({ limit: '4mb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.create(projectId, actor, req.body);
      res.status(info.reused || info.dedupedByTopic ? 200 : 201).json(info);
    }));
  router.post(`${route}/boards/map-import`, authorized, express.json({ limit: '256kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await mapImportService.execute(projectId, actor, boardService, req.body));
    }));
  router.get(`${route}/boards/:boardId`, authorized, handle(async (req, res, projectId, actor) => {
    const board = await boardService.get(
      projectId,
      actor,
      req.params.boardId,
      undefined,
      req.query.version,
      req.query.sheet,
    );
    res.json({
      projectId,
      board,
      actor: {
        actorId: actor.id,
        actorLabel: actor.label,
        ...(actor.ownerUserId ? { ownerUserId: actor.ownerUserId } : {}),
        human: actor.kind === 'human',
        steward: Boolean(actor.steward),
        write: actor.permissions.includes('write'),
      },
    });
  }));
  router.post(`${route}/boards/:boardId/merge`, authorized, express.json({ limit: '16kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.mergeDraft(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/boards/:boardId/fidelity-check`, authorized, express.json({ limit: '4mb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.checkBoardFidelity(projectId, actor, req.params.boardId, req.body));
    }));
  router.get(`${route}/boards/:boardId/sheets`, authorized, handle(async (req, res, projectId, actor) => {
    res.json(await boardService.listSheets(projectId, actor, req.params.boardId));
  }));
  router.post(`${route}/boards/:boardId/sheets`, authorized, express.json({ limit: '16mb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.createSheet(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.put(`${route}/boards/:boardId/sheets/:sheetId`, authorized, express.json({ limit: '64kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.updateSheet(projectId, actor, req.params.boardId, req.params.sheetId, req.body));
    }));
  router.delete(`${route}/boards/:boardId/sheets/:sheetId`, authorized, express.json({ limit: '8kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.deleteSheet(projectId, actor, req.params.boardId, req.params.sheetId, req.body));
    }));
  router.get(`${route}/boards/:boardId/versions`, authorized, handle(async (req, res, projectId, actor) => {
    res.json(await boardService.listVersions(projectId, actor, req.params.boardId));
  }));
  router.post(`${route}/boards/:boardId/versions`, authorized, express.json({ limit: '32kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.createVersion(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/boards/:boardId/versions/:version/rollback`, authorized, express.json({ limit: '32kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.rollbackVersion(
        projectId,
        actor,
        req.params.boardId,
        req.params.version,
        req.body,
      );
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.put(`${route}/boards/:boardId`, authorized, express.json({ limit: '24mb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.update(projectId, actor, req.params.boardId, req.body));
    }));
  router.delete(`${route}/boards/:boardId`, authorized, express.json({ limit: '4kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.remove(projectId, actor, req.params.boardId, req.body?.requestId ?? req.query.requestId));
    }));
  router.post(`${route}/boards/:boardId/frames`, authorized, express.json({ limit: '4mb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.upsertFrame(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.put(`${route}/boards/:boardId/frames`, authorized, express.json({ limit: '16mb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.replaceFrames(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.delete(`${route}/boards/:boardId/frames/:frameId`, authorized, express.json({ limit: '4kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.deleteFrame(projectId, actor, req.params.boardId, req.params.frameId, req.body));
    }));
  router.post(`${route}/boards/:boardId/notes`, authorized, express.json({ limit: '256kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.upsertNote(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.delete(`${route}/boards/:boardId/notes/:noteId`, authorized, express.json({ limit: '4kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.deleteNote(projectId, actor, req.params.boardId, req.params.noteId, req.body));
    }));
  router.delete(`${route}/boards/:boardId/edges/:edgeId`, authorized, express.json({ limit: '4kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.deleteEdge(projectId, actor, req.params.boardId, req.params.edgeId, req.body));
    }));
  router.post(`${route}/boards/:boardId/frames/:frameId/decide`, authorized, express.json({ limit: '400kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.decideFrame(projectId, actor, req.params.boardId, req.params.frameId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.post(`${route}/boards/:boardId/shares`, authorized, express.json({ limit: '8kb' }),
    handle(async (req, res, projectId, actor) => {
      const info = await boardService.createShare(projectId, actor, req.params.boardId, req.body);
      res.status(info.reused ? 200 : 201).json(info);
    }));
  router.delete(`${route}/boards/:boardId/shares/:shareId`, authorized, express.json({ limit: '4kb' }),
    handle(async (req, res, projectId, actor) => {
      res.json(await boardService.revokeShare(
        projectId,
        actor,
        req.params.boardId,
        req.params.shareId,
        req.body?.requestId ?? req.query.requestId,
      ));
    }));
  router.post(`${route}/boards-mcp`, authorized, express.json({ limit: '24mb' }),
    handle(async (req, res, projectId, actor) => {
      const rpc = await handleDesignBoardMcpRpc(projectId, actor, boardService, req.body, deps.service);
      if (rpc.body === undefined) {
        res.status(rpc.status).end();
        return;
      }
      res.status(rpc.status).json(rpc.body);
    }));
  router.post('/design/mcp', express.json({ limit: '24mb' }), async (req, res, next) => {
    try {
      const queryProj =
        typeof req.query.projectId === 'string' && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : typeof req.query.project === 'string' && req.query.project.trim()
            ? req.query.project.trim()
            : '';
      const headerProj = (req.get('x-cds-project-id') ?? '').trim();
      const keyProj = (req as Request & { cdsProjectKey?: { projectId?: string } }).cdsProjectKey?.projectId?.trim() ?? '';
      const rawSelector = queryProj || headerProj || keyProj;
      if (!rawSelector) {
        res.status(400).json({
          error: 'design_project_required',
          message: '请通过 /api/projects/<projectId>/design/drafts-mcp 或携带 ?projectId=<projectId> 指定目标项目。',
        });
        return;
      }
      const resolvedProjectId = deps.resolveProjectId ? deps.resolveProjectId(rawSelector) : rawSelector;
      if (!resolvedProjectId || (deps.knownProjects && !deps.knownProjects().includes(resolvedProjectId))) {
        res.status(404).json({ error: 'design_not_found', message: '没有可访问的设计项目' });
        return;
      }
      const actor = await deps.resolveAccess(req, resolvedProjectId);
      if (!actor) {
        res.status(403).json({
          error: 'design_forbidden',
          message: '当前凭据未绑定该设计项目权限；请使用对应项目的凭据访问草稿 MCP。',
        });
        return;
      }
      const rpc = await handleDesignBoardMcpRpc(resolvedProjectId, actor, boardService, req.body, deps.service);
      if (rpc.body === undefined) {
        res.status(rpc.status).end();
        return;
      }
      res.status(rpc.status).json(rpc.body);
    } catch (err) {
      failure(err, res);
    }
  });
  router.get(`${route}/boards/:boardId/cover`, authorized, handle(async (req, res, projectId, actor) => {
    const cover = await boardService.renderBoardCoverPng(projectId, actor, req.params.boardId);
    if (cover.status === 'busy') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '2');
      res.status(202).json({ status: 'busy', ...(cover.digest ? { digest: cover.digest } : {}) });
      return;
    }
    if (cover.status !== 'ok') {
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.status(404).json({ error: 'board_cover_unavailable', status: cover.status });
      return;
    }
    const etag = `"${cover.digest}"`;
    const versionMatches = typeof req.query.v === 'string' && req.query.v.trim() === cover.digest;
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', versionMatches ? 'private, max-age=86400, immutable' : 'private, max-age=300');
    if (req.get('if-none-match')?.trim() === etag) {
      res.status(304).end();
      return;
    }
    res.send(cover.bytes);
  }));
  router.get(`${route}/boards/:boardId/export`, authorized, handle(async (req, res, projectId, actor) => {
    if (req.query.handoff !== undefined) {
      const rev = typeof req.query.handoff === 'string' && /^[1-9][0-9]*$/.test(req.query.handoff) ? Number(req.query.handoff) : 0;
      const snapshot = await boardService.handoffSnapshot(projectId, actor, req.params.boardId, rev);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ projectId, boardId: snapshot.boardId, format: 'handoff',
        filename: snapshot.boardId + '-R' + rev + '.json', mime: 'application/json', content: JSON.stringify(snapshot, null, 2) });
      return;
    }
    const rawFmt = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'dc-html';
    const validFormats = new Set<DesignBoardExportFormat>(['dc-html', 'canvas', 'tokens', 'zip', 'png', 'pdf']);
    const format = validFormats.has(rawFmt as DesignBoardExportFormat) ? (rawFmt as DesignBoardExportFormat) : undefined;
    if (!format) return invalidDesign('画板导出格式仅支持 dc-html、canvas、tokens、zip、png 或 pdf');
    const frameSelector = typeof req.query.frame === 'string' ? req.query.frame : undefined;
    const sheetId = typeof req.query.sheet === 'string' && req.query.sheet.trim() ? req.query.sheet.trim() : undefined;
    const background = req.query.bg === 'solid' ? 'solid' : 'dots';
    const exported = await boardService.exportBoard(projectId, actor, req.params.boardId, format, frameSelector, { background, sheetId });
    if (req.query.download === 'true') {
      res.attachment(exported.filename);
      res.setHeader('Content-Type', exported.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(exported.bytes ?? exported.content ?? '');
      return;
    }
    const { bytes: _omitBytes, ...jsonPayload } = exported;
    res.json({ projectId, boardId: req.params.boardId.toUpperCase(), format, ...jsonPayload });
  }));
  router.get('/public/design-boards/:token', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const resolved = await boardService.resolvePublicShare(req.params.token, deps.knownProjects?.() ?? []);
      res.json(resolved);
    } catch (error) {
      failure(error, res);
    }
  });
  router.get(`${route}/artifacts/:id`, authorized, handle(async (req, res, projectId, actor) => {
    const artifactId = designId(req.params.id, '稿件附件');
    const artifact = await deps.service.artifact(projectId, actor, artifactId);
    if (req.query.view === 'text') {
      const file = artifact.file;
      if (!file || (!file.text && !/\.(?:diff|patch)$/i.test(file.path))) return invalidDesign('这个附件可下载，无法按 UTF-8 文本读取');
      const parse = (value: unknown, fallback: number) => value === undefined ? fallback
        : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
      const offset = parse(req.query.offset, 0);
      const limit = parse(req.query.limit, 12_000);
      const content = artifact.bytes.toString('utf8');
      if (/\.(?:diff|patch)$/i.test(file.path) && (content.includes('\0') || !Buffer.from(content).equals(artifact.bytes))) {
        return invalidDesign('源码差异不是有效的 UTF-8 文本');
      }
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > content.length
        || !Number.isInteger(limit) || limit < 1 || limit > 16_000) return invalidDesign('请使用有效的文本起点及长度');
      let end = Math.min(offset + limit, content.length);
      const nextChar = content.charCodeAt(end);
      if (nextChar >= 0xdc00 && nextChar <= 0xdfff) end++;
      return res.json({ artifactId, path: file.path, sha256: file.sha256, offset,
        nextOffset: end < content.length ? end : null, text: content.slice(offset, end) });
    }
    const attachment = artifact.attachment ?? (req.query.download === 'true' ? artifact.file?.path.split('/').at(-1) : undefined);
    if (attachment) res.attachment(attachment);
    res.setHeader('Content-Type', artifact.mime);
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (artifact.mime.startsWith('text/html')) {
      // CDN rewriting can inject analytics into an immutable sandboxed document.
      res.setHeader('Cache-Control', 'private, no-store, no-transform');
      res.setHeader('Content-Security-Policy', designPrototypeCsp);
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
    if (artifact.mime.startsWith('text/html') && (req.query.theme === 'light' || req.query.theme === 'dark')) {
      res.send(decorateDesignPrototype(artifact.bytes.toString('utf8')));
      return;
    }
    if (artifact.mime === 'video/mp4') {
      const size = artifact.bytes.length;
      res.setHeader('Accept-Ranges', 'bytes');
      const ranges = req.range(size);
      if (ranges === -1) {
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.sendStatus(416);
      }
      if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
        const [{ start, end }] = ranges;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
        return res.status(206).send(artifact.bytes.subarray(start, end + 1));
      }
    }
    res.send(artifact.bytes);
  }));
  router.use((error: { status?: number }, req: Request, res: Response, next: NextFunction) => {
    if (!res.locals.designAccess || ![400, 413, 415].includes(error.status ?? 0)) return next(error);
    if (error.status === 413 && normalizedDesignPath(req.originalUrl) === '/api/projects/:projectId/design/packages') {
      return res.status(413).json({ error: 'G-09', message: 'G-09 稿件包超过压缩体积限制' });
    }
    res.status(error.status!).json({ error: 'invalid_design', message: error.status === 413 ? '稿件或证据超过体积限制' : '请按设计接口提交有效的 ZIP 或 JSON' });
  });
  return router;
}
