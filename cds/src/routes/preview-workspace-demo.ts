import { Router } from 'express';
import { PREVIEW_DEMO_PROJECT_ID } from '../services/preview-instance-seed.js';
import type { DesignWorkspace } from '../shared/design-workspace.js';
import type { PlanningBoard } from '../shared/engineering-planning.js';

const projectId = PREVIEW_DEMO_PROJECT_ID;
const designId = 'DSN-preview-navigation';
const publisher = { id: projectId, label: 'CDS 演示数据' };

export function createPreviewWorkspaceDemoRouter(enabled: () => boolean): Router {
  const router = Router();
  const path = `/projects/${projectId}`;
  // Public preview reads only generated data. No project stores, credentials, or write routes are involved.
  router.get(`${path}/planning`, (req, res, next) => {
    if (!enabled()) return next();
    const at = new Date().toISOString();
    const board: PlanningBoard = {
      projectId, protocolVersion: 1, permissions: ['read'], today: at.slice(0, 10),
      proposals: [], plans: [], events: [], pendingReviewCount: 0,
      decisions: [{
        id: 'DEC-preview-loading', projectId, version: 1, createdAt: at, updatedAt: at,
        title: '预览导航与加载反馈（演示）', status: 'accepted',
        summary: '从项目列表进入工作区时，先显示骨架，数据返回后在原位显示内容。',
        rationale: '使用同一个只读演示项目查看两个工作区，方便核对入口、等待和结果。',
        source: { type: 'manual', ref: 'CDS 预览演示' },
      }],
      ...(req.query.timeline === '1' ? { timeline: { debts: [], debtEvents: [] } } : {}),
    };
    res.set('Cache-Control', 'private, no-store').json(board);
  });

  router.get(`${path}/design`, (req, res, next) => {
    const { view, designId: requestedId, version, fromVersion } = req.query;
    const list = (view === 'summary' || view === undefined) && requestedId === undefined && version === undefined;
    const detail = (view === undefined || view === 'content') && requestedId === designId && (version === undefined || version === '1');
    if (!enabled() || (!list && !detail) || fromVersion !== undefined) return next();
    const workspace: DesignWorkspace = {
      projectId, frameworks: [],
      permissions: { write: false, review: false, sign: false, steward: false, actorId: publisher.id },
      designs: [{
        id: designId, projectId, comments: [], runs: [], versions: [{
          version: 1, title: '工作区导航（演示稿）', note: '展示工程规划与设计两个入口的加载和结果。',
          createdAt: '2026-12-03T00:00:00.000Z', sourceCommit: '', sha256: '', prototypeId: '', publisher,
          screens: [], acceptance: [], rationale: '从项目列表进入工作区，加载结束后显示可阅读的正文。',
          spec: {}, tags: ['演示数据'], decisionIds: [], resolves: {},
        }],
      }],
    };
    res.set('Cache-Control', 'private, no-store').json(workspace);
  });
  return router;
}
