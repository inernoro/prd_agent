import type { DesignEntry, DesignRun, DesignSlot, DesignVersion } from './design-workspace.js';
import type { AcceptanceCase, AcceptanceCaseResult, AcceptanceComparison, AcceptanceTask, AcceptanceTemplate } from '../acceptance-types.js';
import { designAcceptanceTarget, designDemoImplementationPath, designProgramEvidenceRequired, designSmokeLimits, type DesignSmokeEnvironment } from './design-workspace.js';
import { designKnownIssues, designCoverage, type DesignDimension } from './design-methods.js';
import { designComparisonTarget, designVisualKey, designVisualSlots, designVisualStandard } from './design-visual.js';
import ways from './design-question-ways.json' with { type: 'json' };
import { designHandoffQuestionExpectation, type DesignHandoffCase, type DesignHandoffStep } from './design-handoff.js';

export type DesignQuestionState = 'idle' | 'passed' | 'failed' | 'judging' | 'returned' | 'later';
export type DesignQuestionType = 'equal' | 'number' | 'image' | 'review';
export type DesignQuestionWay = {
  id: string;
  name: string;
  version: number;
  owner: string;
  ask: string;
  what: string;
  how: string[];
  pass: string;
  who: string;
  make: string;
  types: string[];
  on: 'default' | 'needed' | 'add';
  skills: { ask: string[]; answer: string[] };
  standard?: string;
  project?: string;
  history?: Array<{ version: number; at: string; by: string; note?: string }>;
  questionCount?: number;
};

export const designQuestionWays = ways as DesignQuestionWay[];

export const designQuestionArtifactPrefix = (projectId: string) =>
  '/api/projects/' + encodeURIComponent(projectId) + '/design/artifacts/';

export type DesignQuestion = {
  id: string;
  wayId: string;
  title: string;
  expect: string;
  type: DesignQuestionType;
  state: DesignQuestionState;
  screenId?: string;
  slot?: DesignSlot;
  ruleIds?: string[];
  coveredQuestionIds?: string[];
  path?: string;
  steps?: Array<{ action: string; expected: string }>;
  dimension?: DesignDimension;
  actual?: string;
  image?: string;
  reference?: string;
  value?: number;
  standard?: { min?: number; max?: number; maxDifferentPercent?: number };
  expected?: string | number;
  result?: AcceptanceCaseResult;
  comparisons?: Array<Exclude<AcceptanceComparison, 'design'>>;
  comparison?: AcceptanceComparison;
  wrongVersion?: number;
  programCase?: DesignHandoffCase;
};

export function designActiveQuestionWays(entry: DesignEntry, version: DesignVersion, run?: DesignRun,
  catalogue: readonly DesignQuestionWay[] = designQuestionWays): DesignQuestionWay[] {
  const settings = run?.signed ? run.methodSettings : entry.methodSettings?.[version.version];
  const enabled = run?.signed ? run.enabledMethods : entry.enabledMethods?.[version.version];
  const pinned = new Map(version.ways?.map(way => [way.id, way.version]));
  const selected = new Map<string, DesignQuestionWay>();
  for (const way of catalogue) {
    const requested = pinned.get(way.id);
    if (requested !== undefined && way.version !== requested || (selected.get(way.id)?.version ?? 0) > way.version) continue;
    selected.set(way.id, way);
  }
  return [...selected.values()].filter(way => {
    const setting = settings?.[way.id];
    if (setting) return setting.enabled;
    if (enabled?.includes(way.id)) return true;
    if (version.waysOff?.some(row => row.id === way.id)) return false;
    if (pinned.has(way.id)) return true;
    const plan = (version.acceptancePlan as Record<string, { applicable?: boolean; enabled?: boolean } | undefined> | undefined)?.[way.id];
    if (plan) {
      if (plan.applicable === false || plan.enabled === false) return false;
      if (plan.applicable === true) {
        if (way.id === 'human') return version.acceptance.some(rule => rule.how === 'human');
        return true;
      }
    }
    if (way.id === 'regress' && designKnownIssues(entry, version, run).length) return true;
    if (way.on === 'default') return true;
    if (way.on === 'needed') return version.acceptance.some(rule => rule.how === 'human');
    return Boolean(way.id === 'flow' && run?.flows?.length);
  });
}

const questionState = (status?: string): DesignQuestionState =>
  status === 'passed' ? 'passed' : status === 'failed' ? 'failed' : 'idle';

export const uncoveredDesignRisk = '没有检查项管它，要加一项检查';

const controlLabels = new Map([
  ['remove', '移除'], ['test-remove', '移除'], ['delete', '删除'], ['save', '保存'], ['done', '完成'], ['cancel', '取消'],
  ['confirm', '确认'], ['close', '关闭'], ['demo-next', '下一步'], ['demo-restart', '从头开始'], ['check-auto', '让机器查'],
  ['comment-pin', '在画面上评论'], ['confirm-disable', '不查了'], ['confirm-switch', '确认切换'], ['earlier', '此前往来'],
  ['guide-toggle', '看原理'], ['judge-pass', '通过'], ['moves-all', '看全部步骤'], ['reask', '重新查'],
  ['return', '这项写得不对'], ['return-send', '确认退回'], ['round-scope', '更改验收范围'], ['round-start', '开始'],
  ['screen-rules', '全部要求'], ['switch-upgrade', '切换实施版本'], ['test-save', '保存检查项'], ['turn-start', '收到，开始做'],
  ['undo-switch', '改回'], ['versus', '换一个比'], ['way-add', '加验收方式'], ['way-new', '新建验收方式'],
  ['open-points', '看要点'], ['open-original', '看原文'], ['thread-toggle', '看经过'],
]);

function readableHandoffStep(step: DesignHandoffStep) {
  const name = step.selector.match(/\[(?:aria-label|title)\s*=\s*(["'])([^"'\]]+)\1\]/)?.[2];
  const testId = step.selector.match(/\[data-(?:action|testid|test)\s*=\s*["']?([\w-]+)/)?.[1]
    ?? step.selector.match(/^#([\w-]+)$/)?.[1];
  const method = step.selector.match(/\[data-(?:way|check)\s*=\s*["']?([\w-]+)/)?.[1];
  const label = name || (testId && controlLabels.get(testId)) || (method && designQuestionWays.find(way => way.id === method)?.name);
  const target = label ? `「${label}」` : undefined;
  if (step.action === 'expect') return { action: target ? `核对${target}` : '查看操作结果',
    expected: designHandoffQuestionExpectation(step)?.value ?? '与流程预期一致' };
  if (step.action === 'remember') return { action: target ? `记下${target}的当前状态` : '记下操作前的状态', expected: '记录当前状态以供后续核对' };
  if (step.action === 'attach') return { action: `添加附件「${step.name}」`, expected: '附件显示在列表里' };
  if (step.action === 'fill') return { action: `在${target ?? '输入框'}填写测试内容`, expected: '输入框显示填写的内容' };
  if (step.action === 'select') return { action: `在${target ?? '下拉菜单'}选择「${step.value}」`, expected: '选项已选中' };
  return { action: `点${target ?? '流程指定的控件'}`, expected: '进入下一步' };
}

export function designQuestions(entry: DesignEntry, version: DesignVersion, run?: DesignRun, only?: string,
  catalogue?: readonly DesignQuestionWay[], smokeEnvironment: DesignSmokeEnvironment = 'browser'): DesignQuestion[] {
  const active = new Set(only ? [only] : designActiveQuestionWays(entry, version, run, catalogue).map(way => way.id));
  const items: DesignQuestion[] = [];
  const screens = new Map(version.screens.map(screen => [screen.id, screen]));
  const pathFor = (screenId?: string) => {
    const screen = screenId ? screens.get(screenId) : undefined;
    return screen ? screen.impl ?? designDemoImplementationPath(screen) : undefined;
  };
  if (active.has('smoke')) {
    const limit = designSmokeLimits[smokeEnvironment];
    const browser = smokeEnvironment === 'isolated' ? '隔离环境' : '普通浏览器';
    const primary = new Set(version.demo?.map(step => step.screen) ?? []);
    if (!primary.size) for (const screen of version.screens) primary.add(screen.id);
    const matched = new Set<string>();
    for (const screenId of primary) {
      const screen = screens.get(screenId);
      if (!screen) continue;
      const path = pathFor(screenId);
      const observed = run?.smoke?.find(row => row.target === 'page' && row.path === path);
      if (observed) matched.add(observed.id);
      items.push({ id: 'smoke/' + screen.id, wayId: 'smoke', title: screen.name + '可以打开',
        expect: `${browser} ${limit / 1000} 秒内打开，主要内容出现`, expected: 'ready', standard: { max: limit }, type: 'equal',
        path, screenId, state: observed?.actual ? questionState(observed.status) : 'idle', actual: observed?.actual });
    }
    for (const row of run?.smoke ?? []) {
      if (matched.has(row.id)) continue;
      items.push({ id: 'smoke/' + row.id, wayId: 'smoke', title: row.title, expect: row.expected, expected: row.expected,
        type: 'equal', path: row.path, state: row.actual ? questionState(row.status) : 'idle', actual: row.actual });
    }
  }
  if (active.has('compare') || active.has('visual')) {
    for (const screen of version.screens) for (const slot of designVisualSlots(screen)) {
      const key = designVisualKey(screen.id, slot);
      const row = run?.visual?.[key];
      const theme = slot.endsWith('dark') ? 'dark' : 'light';
      const reference = row?.referenceImageId ?? version.renders?.[screen.id]?.[theme]?.id;
      if (active.has('compare')) {
        const measured = row?.checks['V-01'];
        const related = version.acceptance.filter(rule => (rule.screenId === screen.id
          || !rule.screenId && designAcceptanceTarget(version, rule, slot)?.id === screen.id) && rule.how !== 'human' && rule.slots.includes(slot));
        const observed = run?.cells.filter(cell => cell.slot === slot && related.some(rule => rule.id === cell.itemId)) ?? [];
        const state = !row?.imageId || !reference ? 'idle' : observed.some(cell => cell.status === 'failed') ? 'failed'
          : measured?.status === 'passed' && observed.length === related.length && observed.every(cell => cell.status === 'passed') ? 'passed'
          : measured?.status === 'failed' ? 'failed' : 'idle';
        items.push({ id: 'compare/' + key, wayId: 'compare', title: screen.name,
          expect: '两图差异不超过 1%，达到本画面要求', type: 'image', standard: { maxDifferentPercent: 1 },
          path: pathFor(screen.id), screenId: screen.id, slot, ruleIds: related.map(rule => rule.id),
          steps: related.map(rule => ({ action: rule.rule, expected: rule.expected ?? rule.rule })),
          state, actual: measured?.evidence, image: row?.imageId, reference });
      }
      if (!active.has('visual')) continue;
      for (const [id, title, , expect] of designVisualStandard) {
        if (id === 'V-01' || (id === 'V-07' ? theme !== 'dark'
          : id === 'V-08' ? slot !== 'phone-light' : theme !== 'light')) continue;
        const check = row?.checks[id];
        items.push({ id: 'visual/' + key + '/' + id, wayId: 'visual', title, expect,
          type: 'number', path: pathFor(screen.id), screenId: screen.id, slot,
          state: check?.evidence && row?.imageId ? questionState(check.status) : 'idle', actual: check?.evidence, image: row?.imageId });
      }
    }
  }
  if (active.has('regress')) for (const issue of designKnownIssues(entry, version, run)) {
    const result = run?.regress?.[issue.id];
    const screenId = issue.screenIds.find(id => screens.has(id));
    items.push({ id: 'regress/' + issue.id, wayId: 'regress', title: issue.problem, expect: issue.check, expected: issue.check,
      type: 'equal', path: pathFor(screenId), screenId, steps: [{ action: issue.how, expected: issue.check }],
      state: result?.evidence ? questionState(result.status) : 'idle', actual: result?.evidence });
  }
  if (active.has('human')) for (const rule of version.acceptance.filter(rule => rule.how === 'human')) for (const slot of rule.slots) {
    const cell = run?.cells.find(row => row.itemId === rule.id && row.slot === slot);
    items.push({ id: 'human/' + rule.id + '/' + slot, wayId: 'human', title: rule.rule,
      expect: rule.expected ?? rule.rule, type: 'review', screenId: rule.screenId, slot, ruleIds: [rule.id],
      path: pathFor(rule.screenId), state: cell?.debtId ? 'later' : cell?.imageId ? questionState(cell.status) : 'idle',
      actual: cell?.recordedBy ? cell.actual : undefined, image: cell?.imageId });
  }
  if (active.has('flow')) for (const flow of run?.flows ?? []) {
    items.push({ id: 'flow/' + flow.id, wayId: 'flow', title: flow.title, expect: flow.steps.at(-1)?.expected ?? flow.title,
      expected: flow.steps.at(-1)?.expected, type: 'equal', steps: flow.steps,
      state: flow.steps.every(step => step.actual) ? questionState(flow.status) : 'idle', actual: flow.steps.at(-1)?.actual });
  }
  if (active.has('flow') && !run?.flows?.length) for (const flow of version.handoffPlan?.cases ?? []) {
    items.push({ id: 'flow/' + flow.id, wayId: 'flow', title: flow.title, expect: '各步结果符合稿件声明的流程预期', type: 'equal', expected: 'flow-matched',
      screenId: flow.screenId, slot: `${screens.get(flow.screenId)?.viewport ?? 'desktop'}-${flow.theme}`, path: pathFor(flow.screenId),
      ruleIds: flow.ruleIds, steps: flow.steps.map(readableHandoffStep), state: 'idle', programCase: flow });
  }
  for (const question of entry.versionQuestions?.[version.version] ?? []) {
    if (active.has(question.wayId)) items.push(question);
  }
  if (active.has('mece')) for (const dimension of designCoverage(version, run, entry)) {
    for (const [index, row] of dimension.risks.entries()) {
      if (!row.risk.trim() || row.status === 'not_applicable') continue;
      items.push({ id: 'mece/' + dimension.id + '/' + index, wayId: 'mece', title: row.risk,
        expect: '至少一项检查覆盖', type: 'number', standard: { min: 1 }, dimension: dimension.id,
        ruleIds: row.ruleIds, coveredQuestionIds: row.covers, state: 'idle' });
    }
  }
  return items;
}

export function designQuestionCases(entry: DesignEntry, version: DesignVersion, owner: string,
  methods = designActiveQuestionWays(entry, version), templates: readonly AcceptanceTemplate[] = [], observed?: DesignRun,
  smokeEnvironment: DesignSmokeEnvironment = 'browser'): AcceptanceCase[] {
  const wayVersions = new Map(methods.map(way => [way.id, way.version]));
  const draftPath = '/design?' + new URLSearchParams({ project: entry.projectId, design: entry.id, version: String(version.version) });
  const builtin = designQuestions(entry, version, observed, undefined, methods, smokeEnvironment).map((question): AcceptanceCase => ({
    caseId: question.id, title: question.title, module: '设计验收', criticality: 'standard', environments: ['cds'],
    breadcrumb: ['设计', version.title, '验收'], entryPath: question.path ?? draftPath, preconditions: [], inputs: [],
    steps: (question.steps ?? []).map((step, index) => ({ id: 'step-' + (index + 1), ...step })),
    assertions: [
      { id: 'observed', description: question.expect, type: question.type, expected: question.expected, standard: question.standard },
      ...(question.wayId === 'smoke' && question.screenId && question.standard?.max
        ? [{ id: 'elapsed', description: `加载耗时不超过 ${question.standard.max} 毫秒`, type: 'number', standard: question.standard }] : []),
    ],
    evidenceRequired: true, cleanup: 'none', cleanupInstructions: '', owner, wayId: question.wayId,
    wayVersion: wayVersions.get(question.wayId), designId: entry.id, version: version.version,
    screenId: question.screenId, slot: question.slot, ruleIds: question.ruleIds, coveredQuestionIds: question.coveredQuestionIds,
    ...(question.programCase ? { programCase: question.programCase } : {}),
    ...(question.wayId === 'smoke' && question.screenId ? { smokeEnvironment } : {}),
    ...(question.type === 'image' ? { versus: 'design' as const } : {}),
  }));
  const custom = templates.flatMap(template => {
    if (!template.designWay || wayVersions.get(template.designWay.id) !== template.version) return [];
    const way = template.designWay;
    return template.cases.filter(item => item.environments.includes('cds')).map(item => ({
      ...item, caseId: way.id + '/' + item.caseId, wayId: way.id, wayVersion: way.version, designId: entry.id,
      version: version.version, evidenceRequired: true,
    }));
  });
  return [...builtin, ...custom];
}

export const designQuestionPlanEnabled = (version: DesignVersion) =>
  Boolean(version.highlights || version.ways || version.waysOff || designProgramEvidenceRequired(version));

/** 只展示、操作当前稿件这次运行锁定的任务，独立验收无此绑定。 */
export function matchesDesignTask(task: AcceptanceTask, entry: DesignEntry, run: DesignRun): boolean {
  return Boolean(run.taskId) && task.id === run.taskId && task.projectId === entry.projectId && task.designId === entry.id
    && task.version === run.version && task.upgradeId === run.upgradeId && task.commit === run.commit;
}

export function lockedDesignQuestions(task: AcceptanceTask, entry: DesignEntry, version: DesignVersion, run: DesignRun): DesignQuestion[] {
  const legacy = new Map(designQuestions(entry, version, run).map(question => [question.id, question]));
  return task.cases.map(row => {
    const result = task.results[row.caseId];
    const known = legacy.get(row.caseId);
    const visual = row.screenId && row.slot ? run.visual?.[designVisualKey(row.screenId, row.slot as DesignSlot)] : undefined;
    const comparisons = row.wayId === 'compare' ? (['last', 'production'] as const).filter(source => visual?.comparisons?.[source]) : undefined;
    const comparison = row.wayId === 'compare' ? designComparisonTarget(visual, result?.versus, row.versus) : undefined;
    const theme = row.slot?.endsWith('-dark') ? 'dark' : 'light';
    const reference = comparison && comparison !== 'design' ? visual?.comparisons?.[comparison]?.imageId :
      visual?.referenceImageId ?? known?.reference ?? (row.screenId ? version.renders?.[row.screenId]?.[theme]?.id : undefined);
    const prefix = designQuestionArtifactPrefix(entry.projectId);
    const proof = result?.evidence.find(row => row.kind === 'image' && row.url?.startsWith(prefix))?.url?.slice(prefix.length);
    const image = proof && /^[a-z0-9-]+$/i.test(proof) ? proof : known?.image;
    const state = result?.status === 'pass' ? 'passed' : result?.status === 'fail' ? 'failed'
      : result?.status === 'judging' || result?.status === 'returned' ? result.status : 'idle';
    const assertion = row.assertions[0];
    const legacyVisualStandard = row.wayId === 'visual' && assertion.description === '满足该项视觉标准'
      ? designVisualStandard.find(([id]) => row.caseId.endsWith('/' + id))?.[3] : undefined;
    const authored = row.programCase?.steps.map(readableHandoffStep)
      ?? row.steps.filter(step => step.action !== '打开验收画面' || step.expected !== assertion.description);
    const steps = legacyVisualStandard ? authored.map(step =>
      step.expected === assertion.description ? { ...step, expected: legacyVisualStandard } : step) : authored;
    const actual = result?.judgeNote ?? result?.actual;
    return { ...known, id: row.caseId, wayId: row.wayId ?? 'smoke', title: row.title,
      expect: legacyVisualStandard ?? assertion.description, standard: assertion.standard, type: (assertion.scoring ?? assertion.type ?? 'equal') as DesignQuestionType,
      state, result, actual: row.wayId === 'mece' && actual === '本轮有 0 项检查覆盖该风险' ? uncoveredDesignRisk : actual, path: row.entryPath,
      screenId: row.screenId, slot: row.slot as DesignSlot | undefined, ruleIds: row.ruleIds, steps, comparisons, comparison, reference, image,
      wrongVersion: row.wrongVersion };
  });
}
