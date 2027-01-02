import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineeringPlanningService, PlanningError, type PlanningActor } from '../../src/services/engineering-planning.js';
import { FileEngineeringPlanningStore } from '../../src/services/engineering-planning-store.js';
import { validatePlainLanguageDecision } from '../../src/services/engineering-planning-plain-language.js';
import { cleanPlainHeadline } from '../../src/shared/engineering-planning-text.js';
import { extractCuratedPlanningFromDesign } from '../../src/services/engineering-planning-curation.js';
import type { DesignEntry } from '../../src/shared/design-workspace.js';

const projectId = 'prd-agent';
const agentActor: PlanningActor = {
  kind: 'agent',
  id: 'agent-antigravity',
  label: 'Antigravity',
  permissions: ['read', 'propose'],
};
const humanWriter: PlanningActor = {
  kind: 'human',
  id: 'user-owner',
  label: '项目负责人',
  permissions: ['read', 'propose', 'write', 'approve'],
};

const tempDirs: string[] = [];

async function createTempStore(): Promise<FileEngineeringPlanningStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-planning-v2-'));
  tempDirs.push(dir);
  return new FileEngineeringPlanningStore(dir);
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeDesignFixture(): DesignEntry {
  return {
    id: 'DSN-0E5D8912',
    projectId,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2027-01-01T10:00:00.000Z',
    versions: [{
      version: 41,
      title: 'CDS 视觉设计总控',
      createdAt: '2027-01-01T09:00:00.000Z',
      publisher: { kind: 'agent', id: 'designer', label: '设计智能体' },
      note: 'V41 · 交付补充 · 统一设计记录页的关键决策卡片排版',
      screens: [],
      goals: [
        {
          id: 'G-01',
          goal: '工作区首屏进入后三秒内看清状态与下一步',
          doneWhen: '去掉多层边框与多余按钮，用纸面层级和清晰的视觉焦点引导阅读。',
          items: ['A-01', 'A-02'],
        },
        {
          id: 'G-02',
          goal: '关键决策和历史演进支持按日常中文快速回看',
          doneWhen: '把版本杂项与提交编号下沉，首屏只保留结论、原因和拍板人。',
          items: ['A-03'],
        },
      ],
    }],
    feedback: [
      {
        id: 'FDB-001',
        version: 41,
        createdAt: '2027-01-01T09:30:00.000Z',
        author: { kind: 'human', id: 'u1', label: '负责人' },
        status: 'closed',
        title: 'V41 · 交付补充 · 同屏多人取证 · #2512 · main 428f79676',
        body: '确认关键决策不再展示原始提交编号，统一用日常中文写明为什么改。',
        replies: [{
          id: 'R-1',
          at: '2027-01-01T09:40:00.000Z',
          author: { kind: 'agent', id: 'a1', label: '设计智能体' },
          body: '已调整完成，原始编号统一收进折叠抽屉。',
        }],
      },
      {
        id: 'FDB-002',
        version: 41,
        createdAt: '2027-01-01T09:50:00.000Z',
        author: { kind: 'human', id: 'u1', label: '负责人' },
        status: 'open',
        title: '小问题',
        body: '好的',
        replies: [],
      },
    ],
    runs: [],
  } as unknown as DesignEntry;
}

describe('Engineering Planning v2: plain language, silent capture, milestones, PR promotion, and curation', () => {
  it('enforces 4-layer plain-language validation while keeping engScope free for technical provenance', () => {
    const clean = validatePlainLanguageDecision({
      title: '历史整理默认折叠且明确标明来源',
      rationale: '避免首次进入页面被几十条历史整理记录淹没，同时支持随时展开查阅。',
      tradeoff: '查看早期演进时需要多点一次右上角开关。',
      rejectedOption: '直接把所有整理记录铺在首屏时间线上。',
    });
    expect(clean.ok).toBe(true);
    expect(clean.issues).toHaveLength(0);

    const withCode = validatePlainLanguageDecision({
      title: '通过 ```ts const x = 1 ``` 修改决策结构',
      rationale: '需要修改 cds/src/services/engineering-planning.ts 里的字段。',
    });
    expect(withCode.ok).toBe(false);
    expect(withCode.issues.some(v => v.field === 'title' && v.token === '```')).toBe(true);
    expect(withCode.issues.some(v => v.field === 'rationale' && v.token.includes('engineering-planning.ts'))).toBe(true);

    const withShaAndCamel = validatePlainLanguageDecision({
      title: '调整 captureOrigin 与 433c5d9a 逻辑',
      rationale: '为了处理历史记录展示',
    });
    expect(withShaAndCamel.ok).toBe(false);
    expect(withShaAndCamel.issues.some(v => v.token === '433c5d9a')).toBe(true);
  });

  it('cleans noisy version tags, commit hashes, and PR numbers from headlines consistently', () => {
    const dsnHeadline = cleanPlainHeadline('V41 · 交付补充 · 同屏多人取证 · #2512 · main 428f79676');
    expect(dsnHeadline.headline).toBe('同屏多人取证');
    expect(dsnHeadline.versionTag).toBe('V41');
    expect(dsnHeadline.metaTags).toContain('#2512');
    expect(dsnHeadline.metaTags).toContain('main 428f79676');

    const inlineHeadline = cleanPlainHeadline('V41 · 提交 433c5d9a (#889) 统一关键决策排版');
    expect(inlineHeadline.headline).toBe('统一关键决策排版');
    expect(inlineHeadline.versionTag).toBe('V41');
    expect(inlineHeadline.metaTags).toContain('#889');
  });

  it('rejects jargon with 422 on decision.capture and accepts clean plain-Chinese agent captures silently', async () => {
    const store = await createTempStore();
    const service = new EngineeringPlanningService(store, () => new Date('2027-01-02T10:00:00.000Z'));

    await expect(service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-bad-1',
      source: { type: 'manual', ref: 'session:bad-1' },
      title: '修改 captureOrigin 默认值',
      rationale: '在 cds/web/src/pages/engineering-planning/DecisionTimelineWorkspace.tsx 中默认设为关闭。',
    })).rejects.toMatchObject({ status: 422, code: 'plain_language_required' } satisfies Partial<PlanningError>);

    const receipt = await service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-good-1',
      source: { type: 'manual', ref: 'session:good-1' },
      title: '工程规划首屏默认聚焦产品决策',
      rationale: '用户最关心方向与取舍，技术与视觉细节通过顶部分类开关按需展开，减少首屏噪音。',
      category: 'product',
      track: 'branch',
      branch: 'feat/cds-planning-timeline-v2',
      branchTitle: '规划时间线重构',
      owner: '项目负责人',
      agent: 'Antigravity',
      humanQuote: '产品决策通常是用户在意的，技术或样式决策默认次要。',
      tradeoff: '查看底层实现取舍时需点一下技术决策图层开关。',
      rejectedOption: '把产品、技术、视觉全部平铺在同一列不作区分。',
      revisitWhen: '当团队需要以纯架构复盘模式进入规划页时。',
      engScope: 'cds/web/src/pages/engineering-planning/DecisionTimelineWorkspace.tsx',
    });

    expect(receipt.reused).toBe(false);
    expect(receipt.result).toMatchObject({
      status: 'accepted',
      category: 'product',
      track: 'branch',
      branch: 'feat/cds-planning-timeline-v2',
      owner: '项目负责人',
      agent: 'Antigravity',
      captureOrigin: 'live',
    });

    const history = await service.decisionHistory(projectId, humanWriter);
    expect(history.decisions).toHaveLength(1);
    expect(history.decisions[0]).toMatchObject({
      title: '工程规划首屏默认聚焦产品决策',
      owner: '项目负责人',
      agent: 'Antigravity',
      track: 'branch',
      branch: 'feat/cds-planning-timeline-v2',
      captureOrigin: 'live',
    });
  });

  it('supports milestone create, branch binding, reach, and auto-promotes branch decisions when PR merges', async () => {
    const store = await createTempStore();
    const service = new EngineeringPlanningService(
      store,
      () => new Date('2027-01-02T11:00:00.000Z'),
      {
        repositoryFor: () => 'inernoro/prd_agent',
        defaultBranchFor: () => 'main',
      },
    );

    const createdMs = await service.command(projectId, agentActor, {
      type: 'milestone.create',
      requestId: 'ms-1',
      source: { type: 'manual', ref: 'ms:timeline-v2' },
      title: '规划时间线与里程碑档案上线',
      goalSummary: '团队进入项目三秒看清主线与各分支关键拍板，里程碑与决策之间可无缝来回切换。',
      targetDate: '2027-01-15',
      branchIds: ['feat/cds-planning-timeline-v2'],
      owners: [{ name: '项目负责人' }],
    });
    const msId = (createdMs.result as { id: string }).id;

    const captured = await service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-branch-1',
      source: { type: 'manual', ref: 'session:branch-1' },
      title: '分支决策在合入主干后自动晋升到主线轨道',
      rationale: '无需人工维护主线与分支状态，避免页面与真实代码状态脱节。',
      category: 'product',
      track: 'branch',
      branch: 'feat/cds-planning-timeline-v2',
      milestoneId: msId,
      owner: '项目负责人',
      agent: 'Antigravity',
    });
    const decId = (captured.result as { id: string }).id;

    await service.recordGithubObservation(projectId, {
      type: 'pull_request',
      pullRequest: {
        number: 901,
        repository: 'inernoro/prd_agent',
        url: 'https://github.com/inernoro/prd_agent/pull/901',
        title: '重构 CDS 工程规划时间线',
        author: 'inernoro',
        state: 'merged',
        headBranch: 'feat/cds-planning-timeline-v2',
        baseRef: 'main',
        headSha: '1111111111111111111111111111111111111111',
        mergeCommitSha: '2222222222222222222222222222222222222222',
        mergeDeliveryId: 'deliv-901',
        decisionRefs: [decId],
        debtRefs: [],
        observation: { action: 'closed', deliveryId: 'deliv-901' },
        checks: {},
        openedAt: '2027-01-02T10:30:00.000Z',
        updatedAt: '2027-01-02T11:30:00.000Z',
        mergedAt: '2027-01-02T11:30:00.000Z',
      },
    });

    const afterMerge = await service.decisionHistory(projectId, humanWriter);
    expect(afterMerge.decisions[0]).toMatchObject({
      id: decId,
      track: 'main',
      mergedFromBranch: 'feat/cds-planning-timeline-v2',
      mergedAt: '2027-01-02T11:30:00.000Z',
    });

    const reached = await service.command(projectId, humanWriter, {
      type: 'milestone.reach',
      requestId: 'ms-reach-1',
      milestoneId: msId,
      expectedVersion: 1,
      note: '已完成双端实屏验收',
      reachedAt: '2027-01-02',
    });
    expect(reached.result).toMatchObject({ id: msId, status: 'reached', reachedAt: '2027-01-02' });

    const list = await service.milestones(projectId);
    expect(list.items).toHaveLength(1);
    expect(list.items[0].status).toBe('reached');
  });

  it('curates historical goals and feedback from a design entry with explicit curated origin and idempotency', async () => {
    const entry = makeDesignFixture();
    const extracted = extractCuratedPlanningFromDesign(entry, projectId, 'https://miduo.org');
    expect(extracted.milestones).toHaveLength(1);
    expect(extracted.decisions).toHaveLength(3);
    for (const ms of extracted.milestones) {
      expect(ms.draft.captureOrigin).toBe('curated');
    }
    for (const dec of extracted.decisions) {
      expect(dec.draft.captureOrigin).toBe('curated');
      expect(dec.draft.provenance?.level).toBe('backfilled');
      expect(dec.draft.title).not.toMatch(/428f79676|#2512/);
    }
    expect(extracted.decisions.some(d => d.draft.title === '同屏多人取证')).toBe(true);

    const store = await createTempStore();
    const service = new EngineeringPlanningService(
      store,
      () => new Date('2027-01-02T12:00:00.000Z'),
      undefined,
      undefined,
      {
        designEntryFor: async (pid, did) => (pid === projectId && did === 'DSN-0E5D8912' ? entry : undefined),
        publicOrigin: () => 'https://miduo.org',
      },
    );

    const first = await service.curateFromDesign(projectId, humanWriter, 'DSN-0E5D8912', 'curate-req-1');
    const second = await service.curateFromDesign(projectId, humanWriter, 'DSN-0E5D8912', 'curate-req-2');

    expect('milestones' in first.result && 'decisions' in first.result).toBe(true);
    if ('milestones' in first.result && 'decisions' in first.result) {
      expect(first.result.milestones.every(m => m.status === 'created')).toBe(true);
      expect(first.result.decisions.every(d => d.status === 'created')).toBe(true);
    }
    if ('milestones' in second.result && 'decisions' in second.result) {
      expect(second.result.milestones.every(m => m.status === 'existing')).toBe(true);
      expect(second.result.decisions.every(d => d.status === 'existing')).toBe(true);
    }

    const history = await service.decisionHistory(projectId, humanWriter);
    expect(history.decisions).toHaveLength(3);
    expect(history.decisions.every(d => d.captureOrigin === 'curated')).toBe(true);
    expect(history.milestones?.every(m => m.captureOrigin === 'curated')).toBe(true);
  });

  it('rejects code and paths inside humanQuote with 422 plain_language_required', async () => {
    const store = await createTempStore();
    const service = new EngineeringPlanningService(store, () => new Date('2027-01-02T12:10:00.000Z'));

    await expect(service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-bad-quote-1',
      source: { type: 'manual', ref: 'session:bad-quote-1' },
      title: '首屏只展示结论与拍板原因',
      rationale: '用日常中文表达即可，无需出现技术细节。',
      humanQuote: '把 cds/web/src/pages/engineering-planning/DecisionTimelineWorkspace.tsx 里的逻辑改掉。',
    })).rejects.toMatchObject({ status: 422, code: 'plain_language_required' } satisfies Partial<PlanningError>);

    await expect(service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-bad-quote-2',
      source: { type: 'manual', ref: 'session:bad-quote-2' },
      title: '首屏只展示结论与拍板原因',
      rationale: '用日常中文表达即可，无需出现技术细节。',
      humanQuote: '直接参考提交 433c5d9a 里面的 ```ts const x = 1 ``` 做法。',
    })).rejects.toMatchObject({ status: 422, code: 'plain_language_required' } satisfies Partial<PlanningError>);
  });

  it('handles CDS default branch IDs, rejects missing baseRef merges, and transitively promotes stacked PRs once parent lands on main', async () => {
    const store = await createTempStore();
    const service = new EngineeringPlanningService(
      store,
      () => new Date('2027-01-02T12:20:00.000Z'),
      {
        repositoryFor: () => 'inernoro/prd_agent',
        // Simulates CDS Project.defaultBranch storing a branch record ID instead of git branch name
        defaultBranchFor: () => 'prd-agent-main',
      },
      undefined,
      {
        branchesFor: () => [{ id: 'prd-agent-main', branch: 'main', label: '主线', status: 'running', isDefault: true }],
      },
    );

    const captured = await service.command(projectId, agentActor, {
      type: 'decision.capture',
      requestId: 'cap-stacked-1',
      source: { type: 'manual', ref: 'session:stacked-1' },
      title: '子分支改动未进主干前留在分支轨道',
      rationale: '避免尚未进入主线的堆叠分支提前显示为已上主线。',
      category: 'product',
      track: 'branch',
      branch: 'feat/child-stack',
      owner: '项目负责人',
      agent: 'Antigravity',
    });
    const decId = (captured.result as { id: string }).id;

    // 1) Merged PR missing baseRef must NOT promote blindly
    await service.recordGithubObservation(projectId, {
      type: 'pull_request',
      pullRequest: {
        number: 901,
        repository: 'inernoro/prd_agent',
        url: 'https://github.com/inernoro/prd_agent/pull/901',
        title: '缺少基线分支的合并快照',
        author: 'inernoro',
        state: 'merged',
        headBranch: 'feat/child-stack',
        headSha: '9999999999999999999999999999999999999999',
        decisionRefs: [decId],
        debtRefs: [],
        observation: { action: 'closed', deliveryId: 'deliv-901' },
        checks: {},
        openedAt: '2027-01-02T11:50:00.000Z',
        updatedAt: '2027-01-02T11:55:00.000Z',
        mergedAt: '2027-01-02T11:55:00.000Z',
      },
    });
    let history = await service.decisionHistory(projectId, humanWriter);
    expect(history.decisions[0]).toMatchObject({ id: decId, track: 'branch', branch: 'feat/child-stack' });

    // 2) Child PR merges into parent feature branch -> stays on branch track
    await service.recordGithubObservation(projectId, {
      type: 'pull_request',
      pullRequest: {
        number: 902,
        repository: 'inernoro/prd_agent',
        url: 'https://github.com/inernoro/prd_agent/pull/902',
        title: '合并子分支到父特性分支',
        author: 'inernoro',
        state: 'merged',
        headBranch: 'feat/child-stack',
        baseRef: 'feat/parent-stack',
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        mergeCommitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        mergeDeliveryId: 'deliv-902',
        decisionRefs: [decId],
        debtRefs: [],
        observation: { action: 'closed', deliveryId: 'deliv-902' },
        checks: {},
        openedAt: '2027-01-02T12:00:00.000Z',
        updatedAt: '2027-01-02T12:25:00.000Z',
        mergedAt: '2027-01-02T12:25:00.000Z',
      },
    });

    history = await service.decisionHistory(projectId, humanWriter);
    expect(history.decisions[0]).toMatchObject({
      id: decId,
      track: 'branch',
      branch: 'feat/child-stack',
    });
    expect(history.decisions[0].mergedFromBranch).toBeUndefined();

    // 3) Parent PR later merges into Git default branch 'main' -> child decision transitively promotes to main
    await service.recordGithubObservation(projectId, {
      type: 'pull_request',
      pullRequest: {
        number: 903,
        repository: 'inernoro/prd_agent',
        url: 'https://github.com/inernoro/prd_agent/pull/903',
        title: '合并父特性分支到主干',
        author: 'inernoro',
        state: 'merged',
        headBranch: 'feat/parent-stack',
        baseRef: 'main',
        headSha: 'cccccccccccccccccccccccccccccccccccccccc',
        mergeCommitSha: 'dddddddddddddddddddddddddddddddddddddddd',
        mergeDeliveryId: 'deliv-903',
        decisionRefs: [],
        debtRefs: [],
        observation: { action: 'closed', deliveryId: 'deliv-903' },
        checks: {},
        openedAt: '2027-01-02T12:26:00.000Z',
        updatedAt: '2027-01-02T12:30:00.000Z',
        mergedAt: '2027-01-02T12:30:00.000Z',
      },
    });

    history = await service.decisionHistory(projectId, humanWriter);
    expect(history.decisions[0]).toMatchObject({
      id: decId,
      track: 'main',
      mergedFromBranch: 'feat/child-stack',
      mergedAt: '2027-01-02T12:30:00.000Z',
    });
  });

  it('preserves explicit active milestone status on unrelated updates and lets propose agents reach milestones', async () => {
    const store = await createTempStore();
    const service = new EngineeringPlanningService(store, () => new Date('2027-01-02T12:30:00.000Z'));

    const created = await service.command(projectId, agentActor, {
      type: 'milestone.create',
      requestId: 'ms-active-1',
      source: { type: 'manual', ref: 'ms:explicit-active' },
      title: '首期体验改版启动',
      goalSummary: '即使尚未挂接开发分支，也已正式进入进行中阶段。',
      status: 'active',
      branchIds: [],
    });
    const msId = (created.result as { id: string }).id;
    expect(created.result).toMatchObject({ id: msId, status: 'active' });

    const updated = await service.command(projectId, agentActor, {
      type: 'milestone.update',
      requestId: 'ms-active-update-1',
      milestoneId: msId,
      expectedVersion: 1,
      title: '首期体验改版（文案微调）',
    });
    expect(updated.result).toMatchObject({ id: msId, status: 'active', title: '首期体验改版（文案微调）' });

    const reached = await service.command(projectId, agentActor, {
      type: 'milestone.reach',
      requestId: 'ms-active-reach-1',
      milestoneId: msId,
      expectedVersion: 2,
      note: '由具备 propose 权限的协作智能体标记达成',
      reachedAt: '2027-01-02',
    });
    expect(reached.result).toMatchObject({ id: msId, status: 'reached', reachedAt: '2027-01-02' });
  });

  it('allows propose agents to curate designs, skips open discussion threads, checks frozen version, and deduplicates unchanged goals across versions', async () => {
    const entry = makeDesignFixture();
    entry.frozen = 41;
    // Add an open working thread WITH replies that must NOT be curated as a confirmed decision
    entry.feedback?.push({
      id: 'FDB-OPEN-WITH-REPLY',
      version: 41,
      createdAt: '2027-01-01T10:00:00.000Z',
      author: { kind: 'human', id: 'u1', label: '负责人' },
      status: 'open',
      stage: 'working',
      title: '仍在讨论中的卡片间距选项',
      body: '还没定方案，大家先看看两种间距',
      replies: [{
        id: 'R-open-1',
        at: '2027-01-01T10:05:00.000Z',
        author: { kind: 'agent', id: 'a1', label: '设计智能体' },
        body: '还没有结论，请先比较两种方案。',
      }],
    } as NonNullable<DesignEntry['feedback']>[number]);

    const store = await createTempStore();
    const service = new EngineeringPlanningService(
      store,
      () => new Date('2027-01-02T12:40:00.000Z'),
      undefined,
      undefined,
      {
        designEntryFor: async (pid, did) => (pid === projectId && did === 'DSN-0E5D8912' ? entry : undefined),
        publicOrigin: () => 'https://miduo.org',
      },
    );

    const v41 = await service.curateFromDesign(projectId, agentActor, 'DSN-0E5D8912', 'curate-v41');
    expect('milestones' in v41.result && 'decisions' in v41.result).toBe(true);

    let history = await service.decisionHistory(projectId, humanWriter);
    expect(history.milestones?.[0]).toMatchObject({ status: 'reached' });
    expect(history.decisions.some(d => d.title.includes('仍在讨论中的卡片间距选项'))).toBe(false);

    // Advance design entry to unfrozen V42 (entry.frozen stays 41), changing G-01 while keeping G-02 identical
    entry.versions.push({
      ...entry.versions[0],
      version: 42,
      createdAt: '2027-01-02T12:35:00.000Z',
      goals: [
        {
          id: 'G-01',
          goal: '首屏增加里程碑航标带并支持无感连续跳转',
          doneWhen: '点击里程碑卡片可直接过渡到档案视图，返回时明确高亮原卡片。',
          items: ['A-04'],
        },
        entry.versions[0].goals![1],
      ],
    } as DesignEntry['versions'][number]);

    const v42 = await service.curateFromDesign(projectId, agentActor, 'DSN-0E5D8912', 'curate-v42');
    const v42Repeat = await service.curateFromDesign(projectId, agentActor, 'DSN-0E5D8912', 'curate-v42-repeat');
    expect('milestones' in v42.result && 'decisions' in v42.result).toBe(true);
    if ('milestones' in v42.result && 'decisions' in v42.result) {
      expect(v42.result.milestones[0].status).toBe('created');
      expect(v42.result.decisions.some(d => d.sourceRef.startsWith('design:DSN-0E5D8912:goal:G-01:') && d.status === 'created')).toBe(true);
      expect(v42.result.decisions.some(d => d.sourceRef.startsWith('design:DSN-0E5D8912:goal:G-02:') && d.status === 'existing')).toBe(true);
    }
    if ('milestones' in v42Repeat.result && 'decisions' in v42Repeat.result) {
      expect(v42Repeat.result.milestones.every(m => m.status === 'existing')).toBe(true);
      expect(v42Repeat.result.decisions.every(d => d.status === 'existing')).toBe(true);
    }

    history = await service.decisionHistory(projectId, humanWriter);
    expect(history.milestones).toHaveLength(2);
    const v42Ms = history.milestones?.find(m => m.title.includes('V42'));
    expect(v42Ms?.status).toBe('active');
    expect(v42Ms?.reachedAt).toBeUndefined();
    expect(history.decisions.some(d => d.title.includes('首屏增加里程碑航标带'))).toBe(true);
  });
});
