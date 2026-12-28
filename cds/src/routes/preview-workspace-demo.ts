import { Router } from 'express';
import { PREVIEW_DEMO_PROJECT_ID } from '../services/preview-instance-seed.js';
import { appendRecord, attachRecordTraces, deploymentItems, milestones, readTopics, type RecordIndex } from '../services/design-record.js';
import type { RecordFact } from '../shared/design-record.js';
import type { DesignEntry, DesignVersion, DesignWorkspace } from '../shared/design-workspace.js';
import type { PlanningBoard, PlanningDecisionHistory } from '../shared/engineering-planning.js';

const projectId = PREVIEW_DEMO_PROJECT_ID;
const designId = 'DSN-preview-navigation';
const publisher = { id: projectId, label: 'CDS 演示数据' };

export function navigationExample(): DesignEntry {
  const startedAt = '2026-12-03T00:00:00.000Z';
  const round = 'UPG-demo-navigation';
  const version: DesignVersion = {
    version: 1, title: '工作区导航（演示稿）', note: '展示工程规划与设计两个入口的加载和结果。',
    createdAt: startedAt, sourceCommit: '', sha256: '', prototypeId: '', publisher, screens: [],
    rationale: '从项目列表进入工作区，加载结束后显示可阅读的正文。',
    goals: [{ id: 'G-01', goal: '新成员能从项目列表找到工程规划和设计',
      doneWhen: '在手机和桌面分别找到两个入口，分清加载中与已打开，并能返回原项目。', items: ['A-01', 'A-02'] }],
    acceptance: ['两个入口都标明工作区名称，等待时保留项目名。', '正文就绪后可阅读，返回时仍选中原项目。']
      .map((rule, i) => ({ id: 'A-0' + (i + 1), rule, how: 'human', priority: 'high', slots: ['desktop-light', 'phone-light'] })),
    spec: {}, tags: ['演示数据'], decisionIds: [], resolves: {},
  };
  const goal = milestones(version)[0];
  const designer = { id: 'demo-design', kind: 'design-agent' as const, label: '导航设计（演示）' };
  const original = '从项目卡片的更多菜单进入两个工作区';
  const base: RecordFact = { id: 'demo-start', kind: '提议', topic: 'navigation', parents: [], lead: original,
    version: 1, round, itemIds: ['A-01'], goal: goal.id, milestone: goal.milestone, at: startedAt, author: designer, refs: [] };
  const facts: RecordFact[] = [
    base,
    { ...base, id: 'demo-load', topic: 'loading', parents: [base.topic], at: '2026-12-03T01:00:00.000Z',
      lead: '等待正文时保留项目名和工作区标题，让人知道自己进了哪里' },
    { ...base, id: 'demo-change', topic: 'entry', parents: [base.topic], at: '2026-12-03T02:00:00.000Z',
      lead: '把工程规划和设计直接列在项目卡片上',
      change: { type: '替换', from: base.topic, before: original, reason: '首次使用的人找不到更多菜单里的入口。' } },
    { ...base, id: 'demo-late', kind: '回复', itemIds: ['A-02'], at: '2026-12-04T03:00:00.000Z',
      author: { id: 'demo-impl', kind: 'impl-agent', label: '导航实现（演示）' },
      lead: '手机直达后，返回时仍要选中原项目\n补充昨天的原计划。手机上也有人漏看更多菜单，改成直达后还要验证能否回到原项目。' },
  ];
  const index = facts.reduce<RecordIndex>(appendRecord, new Map());
  const entry: DesignEntry = { id: designId, projectId, comments: [], runs: [], versions: [version],
    upgrade: { id: round, targetVersion: 1, status: 'active', startedAt, startedBy: designer.id },
    recordAt: facts.at(-1)!.at };
  return { ...entry, recordTopics: attachRecordTraces(entry, readTopics(index)),
    recordDeployment: { version: version.version, target: 'unbound', status: 'unverified', items: deploymentItems(entry, version) } };
}

export function createPreviewWorkspaceDemoRouter(enabled: () => boolean): Router {
  const router = Router();
  const path = `/projects/${projectId}`;
  // Public preview reads only generated data. No project stores, credentials, or write routes are involved.
  router.get(`${path}/planning`, (req, res, next) => {
    if (!enabled()) return next();
    const at = '2026-12-03T02:00:00.000Z';
    const board: PlanningBoard = {
      projectId, protocolVersion: 1, permissions: ['read'], today: new Date().toISOString().slice(0, 10),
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
    res.set('Cache-Control', 'private, no-store');
    if (req.query.view === 'history') {
      const { id, title, rationale, status, summary } = board.decisions[0];
      return res.json({ projectId, decisions: [{ id, title, rationale, status, summary,
        day: at.slice(0, 10), dateSource: 'entry' }] } satisfies PlanningDecisionHistory);
    }
    res.json(board);
  });

  router.get(`${path}/design`, (req, res, next) => {
    const { view, designId: requestedId, version, fromVersion } = req.query;
    const list = (view === 'summary' || view === undefined) && requestedId === undefined && version === undefined;
    const detail = (view === undefined || view === 'content') && requestedId === designId && (version === undefined || version === '1');
    if (!enabled() || (!list && !detail) || fromVersion !== undefined) return next();
    const workspace: DesignWorkspace = {
      projectId, frameworks: [],
      permissions: { write: false, review: false, sign: false, steward: false, actorId: publisher.id },
      designs: [navigationExample()],
    };
    res.set('Cache-Control', 'private, no-store').json(workspace);
  });
  return router;
}
