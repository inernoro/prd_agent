import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcceptanceCase } from '../../src/acceptance-types.js';
import { AcceptanceError, AcceptanceTaskService } from '../../src/services/acceptance-tasks.js';
import { designProgramAnswer } from '../../src/services/design-question-evidence.js';
import { StateService } from '../../src/services/state.js';
import { designActiveQuestionWays, designQuestionCases, designQuestionPlanEnabled, designQuestionWays, lockedDesignQuestions } from '../../src/shared/design-questions.js';
import type { DesignEntry, DesignRun, DesignVersion } from '../../src/shared/design-workspace.js';

const projectId = 'v37-task-fixture';
const designId = 'DSN-V37-FIXTURE';
const taskId = 'atask_v37_fixture';
const commit = 'a'.repeat(40);
const otherCommit = 'b'.repeat(40);
const asker = 'fixture-author';
const answerer = 'fixture-answerer';
const judge = 'fixture-reviewer';
const assertionId = 'observed';

type DesignAssertion = AcceptanceCase['assertions'][number] & {
  type: 'equal' | 'number' | 'image' | 'review';
  expected?: string | number;
  standard?: { min?: number; max?: number; maxDifferentPercent?: number };
};

function question(caseId: string, definition: Omit<DesignAssertion, 'id' | 'description'>): AcceptanceCase {
  const assertion: DesignAssertion = { id: assertionId, description: '核对合成页面的实测结果', ...definition };
  return {
    caseId, title: caseId, module: '设计验收', criticality: 'core', environments: ['cds'],
    breadcrumb: ['设计', '验收'], entryPath: '/fixture', preconditions: [], inputs: [],
    steps: [{ id: 'inspect', action: '打开夹具画面', expected: '读取实际结果' }],
    assertions: [assertion], evidenceRequired: true, cleanup: 'none', cleanupInstructions: '', owner: asker,
  };
}

function round(cases: AcceptanceCase[]) {
  return { id: taskId, projectId, designId, version: 37, upgradeId: 'upgrade-v37-fixture', commit,
    scope: 'all' as const, cases, title: 'V37 合成验收', actorId: asker };
}

function trace(submissionId: string, observation: { text: string } | { value: number }) {
  return { submissionId, evidence: [{ kind: 'trace' as const, assertionId, commit, caption: '实测记录', ...observation }] };
}

function markedImage(submissionId: string, image: string) {
  return { submissionId, evidence: [{ kind: 'image' as const, assertionId, commit, caption: '圈出实测内容',
    url: `https://evidence.example.com/${image}.png`, marks: [{ x: 0.2, y: 0.2, w: 0.4, h: 0.4 }] }] };
}

describe('V37 结构化设计验收任务', () => {
  let dir: string;
  let statePath: string;
  let state: StateService;
  let service: AcceptanceTaskService;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-v37-acceptance-'));
    vi.stubEnv('CDS_CACHE_BASE', path.join(dir, 'cache'));
    statePath = path.join(dir, 'state.json');
    state = new StateService(statePath);
    state.load();
    state.addProject({ id: projectId, slug: projectId, name: 'V37 合成项目', kind: 'git', createdAt: '', updatedAt: '' });
    service = new AcceptanceTaskService(state, { now: () => new Date('2026-12-02T10:00:00Z') });
  });

  afterEach(async () => {
    await state.flush().catch(() => {});
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function claim(cases: AcceptanceCase[], label = '执行者') {
    await service.ensureDesignTask(round(cases));
    return service.claim(taskId, label, answerer);
  }

  it('视觉题显示逐项标准，旧任务只在读取时补正文', async () => {
    const version = { version: 37, title: '视觉标准示例', screens: [
      { id: 'demo', name: '示例画面', route: '#/demo', viewport: 'desktop', themes: ['light'], impl: '/demo' },
    ], acceptance: [], waysOff: [{ id: 'visual', reason: '下轮暂停' }] } as DesignVersion;
    const entry: DesignEntry = { id: designId, projectId, versions: [version], comments: [], runs: [] };
    const run: DesignRun = { id: 'RUN-test', version: 37, commit, target: 'installed', previewUrl: 'https://preview.example.com/',
      createdAt: '2026-12-02T10:00:00Z', verdict: 'needs_evidence', issues: {}, cells: [] };
    const expected = '浮层与内容不重叠，中文词不被截断。';
    const placeholder = '满足该项视觉标准';
    const visual = designQuestionWays.find(way => way.id === 'visual')!;
    const enabled = { ...version, waysOff: [], ways: [{ id: visual.id, version: visual.version }] };
    const item = designQuestionCases(entry, enabled, asker, [visual])
      .find(row => row.caseId.endsWith('/V-03'))!;
    expect.soft(item.assertions[0].description).toBe(expected);
    expect.soft(item.steps).toEqual([]);

    const old = { ...item, assertions: [{ ...item.assertions[0], description: placeholder }],
      steps: [{ id: 'step-1', action: '打开验收画面', expected: placeholder }] };
    const custom = { ...old, caseId: 'visual/demo/desktop-light/V-04',
      assertions: [{ ...item.assertions[0], description: '核对指定容器的滚动结果' }],
      steps: [{ id: 'step-1', action: '滚动内层容器', expected: '只滚动指定容器' }] };
    const task = await service.ensureDesignTask(round([old, custom]));
    const [legacy, preserved] = lockedDesignQuestions(task, entry, version, run);
    expect.soft(legacy.expect).toBe(expected);
    expect.soft(legacy.steps).toEqual([]);
    expect(preserved.expect).toBe(custom.assertions[0].description);
    expect(preserved.steps).toEqual(custom.steps);
    expect(service.getTask(taskId).cases[0]).toEqual(old);
  });

  it('MECE 只认可本轮实际锁定的覆盖题', async () => {
    const risk = { ...question('mece/experience/0', { type: 'number', standard: { min: 1 } }),
      wayId: 'mece', ruleIds: ['A-01'], coveredQuestionIds: ['flow/check-page'] };
    const otherRisk = { ...risk, caseId: 'mece/experience/1', ruleIds: ['A-01'] };
    const flow = { ...question('flow/check-page', { type: 'equal', expected: '已进入' }), wayId: 'flow' };
    const version = { version: 37, sha256: 'b'.repeat(64), screens: [], acceptance: [] } as unknown as DesignVersion;
    const run: DesignRun = { id: 'RUN-test', version: 37, commit, target: 'installed', previewUrl: 'https://preview.example.com/',
      createdAt: '2026-12-02T10:00:00Z', verdict: 'needs_evidence', issues: {}, cells: [] };
    const detached = await service.ensureDesignTask(round([risk, otherRisk]));
    expect(designProgramAnswer(version, run, detached, risk)?.assertions[0].passed).toBe(false);
    const attached = await service.ensureDesignTask({ ...round([risk, otherRisk, flow]), id: 'atask_mece_covered' });
    expect(designProgramAnswer(version, run, attached, risk)?.assertions[0].passed).toBe(true);
  });

  it('相同轮次可幂等创建，不能用同编号替换部署或锁定的试题', async () => {
    const item = question('flow/settings', { type: 'equal', expected: '设置已保存' });
    const original = round([item]);
    const [first, replay] = await Promise.all([
      service.ensureDesignTask(original),
      service.ensureDesignTask(structuredClone(original)),
    ]);
    expect(first.id).toBe(taskId);
    expect(replay).toEqual(first);
    expect(service.listTasks(projectId).map(task => task.id)).toEqual([taskId]);

    await expect(service.ensureDesignTask({ ...original, commit: otherCommit }))
      .rejects.toMatchObject({ status: 409 });
    const rewritten = question(item.caseId, { type: 'equal', expected: '无需保存' });
    await expect(service.ensureDesignTask({ ...original, cases: [rewritten] }))
      .rejects.toMatchObject({ status: 409 });
    expect(service.getTask(taskId).cases).toEqual(first.cases);
    expect(service.getTask(taskId).cases[0].assertions[0]).toMatchObject({ expected: '设置已保存' });
  });

  it('由 CDS 判文字相等和有限数值范围，范围包含零及两个端点', async () => {
    const samples = [
      { id: 'flow/right', definition: { type: 'equal', expected: '设置已保存' }, observation: { text: '设置已保存' }, pass: true },
      { id: 'flow/wrong', definition: { type: 'equal', expected: '设置已保存' }, observation: { text: '保存未完成' }, pass: false },
      { id: 'smoke/min', definition: { type: 'number', standard: { min: 0, max: 3 } }, observation: { value: 0 }, pass: true },
      { id: 'smoke/max', definition: { type: 'number', standard: { min: 0, max: 3 } }, observation: { value: 3 }, pass: true },
      { id: 'smoke/slow', definition: { type: 'number', standard: { min: 0, max: 3 } }, observation: { value: 3.01 }, pass: false },
    ] satisfies Array<{ id: string; definition: Omit<DesignAssertion, 'id' | 'description'>;
      observation: { text: string } | { value: number }; pass: boolean }>;
    const { leaseToken } = await claim(samples.map(({ id, definition }) => question(id, definition)));

    for (const [index, { id, observation, pass }] of samples.entries()) {
      const payload = trace(`observed-${index}`, observation);
      const saved = await service.submit(taskId, id, leaseToken, payload, answerer);
      expect(saved.results[id]).toMatchObject({
        status: pass ? 'pass' : 'fail',
        assertions: [{ id: assertionId, passed: pass }],
        evidence: [expect.objectContaining({ commit, ...observation })],
      });
    }
    expect(service.getTask(taskId).summary).toMatchObject({ planned: 5, pass: 3, fail: 2, gate: 'fail' });
  });

  it('提交只接受本次部署、提问中定义的证据和当前租约的认证身份', async () => {
    const item = question('smoke/settings', { type: 'number', standard: { max: 3 } });
    const { leaseToken } = await claim([item]);
    const good = trace('scope-evidence', { value: 2 });
    const provided = good.evidence[0];
    const rejected = [
      { ...good, evidence: [] },
      { ...good, evidence: [{ ...provided, commit: otherCommit }] },
      { ...good, evidence: [{ ...provided, commit: undefined }] },
      { ...good, evidence: [{ ...provided, assertionId: 'unasked' }] },
      { ...good, evidence: [{ ...provided, value: Number.POSITIVE_INFINITY }] },
      { ...good, status: 'pass', assertions: [{ id: assertionId, passed: true }], evidence: [] },
    ];
    for (const payload of rejected) {
      await expect(service.submit(taskId, item.caseId, leaseToken, payload, answerer)).rejects.toBeInstanceOf(AcceptanceError);
    }
    await expect(service.submit(taskId, item.caseId, leaseToken, good, judge)).rejects.toBeInstanceOf(AcceptanceError);
    expect(service.getTask(taskId).summary).toMatchObject({ pass: 0, fail: 0, notRun: 1, gate: 'fail' });
    await service.submit(taskId, item.caseId, leaseToken, good, answerer);
    await service.submit(taskId, item.caseId, leaseToken, good, answerer);
    expect(service.getTask(taskId).results[item.caseId].attempts).toHaveLength(1);
  });

  it('圈图只产生待判，答题身份不可自判，独立身份可在租约释放后评判', async () => {
    const item = question('human/settings/desktop-light', { type: 'review' });
    const answererLabel = '合成答题成员';
    const judgeLabel = '合成评审成员';
    const { leaseToken } = await claim([item], judgeLabel);
    await expect(service.judgeDesignCase(taskId, item.caseId, judge, 'pass', '看到确认提示'))
      .rejects.toBeInstanceOf(AcceptanceError);
    const proof = markedImage('review-image', 'first');
    const submitted = await service.submit(taskId, item.caseId, leaseToken, proof, answerer, answererLabel);
    expect(submitted.results[item.caseId]).toMatchObject({
      status: 'judging', submittedBy: answerer, submittedByLabel: answererLabel, evidence: proof.evidence,
    });
    expect(submitted.summary).toMatchObject({ pass: 0, fail: 0, gate: 'fail' });
    const replay = await service.submit(taskId, item.caseId, leaseToken, proof, answerer, '后来变更的显示名');
    expect(replay.results[item.caseId]).toEqual(submitted.results[item.caseId]);
    await expect(service.judgeDesignCase(taskId, item.caseId, answerer, 'pass', '自己已看过'))
      .rejects.toBeInstanceOf(AcceptanceError);
    await expect(service.judgeDesignCase(taskId, item.caseId, judge, 'pass', '  '))
      .rejects.toBeInstanceOf(AcceptanceError);
    await service.release(taskId, leaseToken, answerer);
    await service.judgeDesignCase(taskId, item.caseId, judge, 'pass', '看到确认提示', 'review-fixture', judgeLabel);
    const rebuilt = new StateService(statePath);
    rebuilt.load();
    const persisted = new AcceptanceTaskService(rebuilt).getTask(taskId).results[item.caseId];
    expect(persisted).toMatchObject({
      status: 'pass', submittedBy: answerer, submittedByLabel: answererLabel,
      judgedBy: judge, judgedByLabel: judgeLabel, judgedAt: expect.any(String), judgeNote: '看到确认提示',
      attempts: [expect.objectContaining({ status: 'judging', submittedBy: answerer, submittedByLabel: answererLabel, evidence: proof.evidence })],
    });
  });

  it('退回和重答保留原证据、往返原因与重新判分，重载后可回读', async () => {
    const item = question('human/settings/desktop-dark', { type: 'review' });
    const { leaseToken } = await claim([item]);
    const original = markedImage('original-answer', 'before');
    const resubmitted = markedImage('replacement-answer', 'after');
    const returnReason = '请明确确认状态出现在哪一步';
    const reaskNote = '已补充出现确认状态的步骤';

    await service.submit(taskId, item.caseId, leaseToken, original, answerer);
    await service.returnDesignCase(taskId, item.caseId, judge, returnReason);
    const returned = service.getTask(taskId);
    expect(returned.results[item.caseId].status).toBe('returned');
    expect(returned.summary).toMatchObject({ pass: 0, fail: 0, gate: 'fail' });
    await service.reaskDesignCase(taskId, item.caseId, asker, reaskNote);
    const awaitingAnswer = service.getTask(taskId);
    expect(awaitingAnswer.results[item.caseId]?.status ?? 'not-run').toBe('not-run');
    await expect(service.judgeDesignCase(taskId, item.caseId, judge, 'pass', '旧证据不能判这轮'))
      .rejects.toBeInstanceOf(AcceptanceError);

    await service.submit(taskId, item.caseId, leaseToken, resubmitted, answerer);
    await service.judgeDesignCase(taskId, item.caseId, judge, 'pass', '看到补充步骤的确认状态');
    const rebuilt = new StateService(statePath);
    rebuilt.load();
    const persisted = new AcceptanceTaskService(rebuilt).getTask(taskId);
    expect(persisted.results[item.caseId]).toMatchObject({
      status: 'pass', judgedBy: judge, judgeNote: '看到补充步骤的确认状态', evidence: resubmitted.evidence,
      attempts: expect.arrayContaining([
        expect.objectContaining({ submissionId: original.submissionId, evidence: original.evidence }),
        expect.objectContaining({ submissionId: resubmitted.submissionId, evidence: resubmitted.evidence }),
      ]),
    });
    expect(JSON.stringify(persisted)).toContain(returnReason);
    expect(JSON.stringify(persisted)).toContain(reaskNote);
  });

  it('普通答题者填入像素差异值不能产生通过的两图结果', async () => {
    const item = question('compare/settings/desktop-light', { type: 'image', standard: { maxDifferentPercent: 1 } });
    const { leaseToken } = await claim([item]);
    const screenshot = markedImage('forged-pixel-difference', 'comparison');
    const payload = { ...screenshot, evidence: screenshot.evidence.map(row => ({ ...row, diffPercent: 0 })) };

    await expect(service.submit(taskId, item.caseId, leaseToken, payload, answerer)).rejects.toBeInstanceOf(AcceptanceError);
    expect(service.getTask(taskId).summary).toMatchObject({ pass: 0, fail: 0, notRun: 1, gate: 'fail' });
  });

  it('带程序取证与验收计划的稿件无需额外申明 ways/highlights/demo，默认开启七种验收方式检查项与全画面冒烟', () => {
    const version = {
      version: 1,
      title: '默认七种验收方式检查项示例',
      acceptanceMode: 'objective',
      demoData: { files: ['src/fixtures.ts', 'src/data-design.ts'], sha256: 'c'.repeat(64) },
      goals: [{ id: 'G-01', goal: '两个画面均可独立到达并验收', doneWhen: 'A-01 与 A-02 均通过', items: ['A-01', 'A-02'] }],
      screens: [
        { id: 'library', name: '混排主页', route: '#/design', viewport: 'desktop', themes: ['light', 'dark'], impl: '/design' },
        { id: 'modal-export', name: '导出弹窗独立画面', route: '#/design?panel=export', viewport: 'desktop', themes: ['light'], impl: '/design?panel=export' },
      ],
      acceptance: [
        { id: 'A-01', rule: '打开导出弹窗显示四层格式', expected: '检查：四层导出格式完整可见。', how: 'measure', interaction: true,
          screenId: 'modal-export', slots: ['desktop-light'], priority: 'high', dimension: 'correctness' },
        { id: 'A-02', rule: '混排主页分区层级清晰', expected: '审阅者无需二次展开即可分辨画板与设计稿。', how: 'human',
          screenId: 'library', slots: ['desktop-light'], priority: 'normal', dimension: 'experience' },
      ],
      handoffPlan: {
        cases: [{
          id: 'open-export-flow', title: '直达导出弹窗并核对格式', screenId: 'modal-export', ruleIds: ['A-01'], theme: 'light',
          steps: [{ action: 'click', selector: '[data-tab="json"]' }, { action: 'expect', selector: '[data-export-ready]', check: 'visible' }],
        }],
      },
      risks: [
        { dimension: 'correctness', risk: '导出格式缺失', ruleIds: ['A-01'] },
        { dimension: 'experience', risk: '混排区分不清', ruleIds: ['A-02'] },
      ],
      acceptancePlan: {
        mece: { applicable: true },
        compare: { applicable: true },
        visual: { applicable: true },
        regress: { applicable: true },
        flow: { applicable: true },
        human: { applicable: true },
        smoke: { applicable: true },
        debt: { applicable: false, reason: '本稿全部规则具备明确判定手段' },
      },
    } as unknown as DesignVersion;
    const entry: DesignEntry = {
      id: designId, projectId, versions: [version], comments: [], runs: [],
      knownIssues: [{ id: 'K-01', problem: '导出弹窗曾遮挡底栏', sources: [{ kind: 'defect', ref: 'DEF-1', count: 1 }],
        how: '打开导出弹窗', check: '弹窗完整落在视口内', screenIds: ['modal-export'], at: '2026-12-15T00:00:00Z', by: asker }],
    };

    expect(version.ways).toBeUndefined();
    expect(version.highlights).toBeUndefined();
    expect(version.demo).toBeUndefined();
    expect(designQuestionPlanEnabled(version)).toBe(true);

    const activeIds = designActiveQuestionWays(entry, version).map(way => way.id);
    expect(activeIds).toEqual(['smoke', 'compare', 'regress', 'human', 'flow', 'visual', 'mece']);

    const cases = designQuestionCases(entry, version, asker);
    expect(cases.filter(item => item.wayId === 'smoke').map(item => item.caseId)).toEqual([
      'smoke/library',
      'smoke/modal-export',
    ]);
    expect(cases.some(item => item.caseId === 'flow/open-export-flow')).toBe(true);
    expect(cases.some(item => item.wayId === 'visual' && item.screenId === 'modal-export')).toBe(true);
    expect(cases.some(item => item.wayId === 'mece')).toBe(true);
    expect(cases.some(item => item.caseId === 'regress/K-01')).toBe(true);
    expect(cases.some(item => item.caseId === 'human/A-02/desktop-light')).toBe(true);

    const optedOutByPlan = {
      ...version,
      acceptancePlan: {
        ...version.acceptancePlan,
        flow: { applicable: true, enabled: false, reason: '本轮暂停流程重放' },
        regress: { applicable: false, reason: '本轮已独立归档旧问题，豁免历史回归' },
      },
      waysOff: [{ id: 'visual', reason: '本轮仅核对对照图与冒烟' }],
    };
    expect(designActiveQuestionWays(entry, optedOutByPlan).map(way => way.id)).toEqual([
      'smoke', 'compare', 'human', 'mece',
    ]);
  });
});
