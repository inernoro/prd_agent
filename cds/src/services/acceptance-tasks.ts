import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { StateService } from './state.js';
import type {
  AcceptanceAssertion, AcceptanceCase, AcceptanceCaseResult, AcceptanceComparison, AcceptanceEnvironment, AcceptanceEvidence, AcceptanceJudgeType, AcceptanceReportSource,
  AcceptanceSubmission, AcceptanceSummary, AcceptanceTask, AcceptanceTemplate, DesignAcceptanceTaskInput, DesignProgramAnswer, StoredAcceptanceTask,
} from '../acceptance-types.js';
import { designQuestionArtifactPrefix, designQuestionWays, type DesignQuestionWay } from '../shared/design-questions.js';

export class AcceptanceError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

function reject(code: string, message: string, status = 400): never { throw new AcceptanceError(status, code, message); }
function text(value: unknown, label: string, optional = false, max = 8_000): string {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max) reject('invalid_input', `${label}不能为空或超过长度限制`);
  return value.trim();
}
function list(value: unknown, label: string, max = 200): unknown[] {
  if (!Array.isArray(value) || value.length > max) reject('invalid_input', `${label}须为列表且不能超过 ${max} 项`);
  return value;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('invalid_input', '请提交结构化对象');
  return value as Record<string, unknown>;
}
function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) reject('duplicate_id', `${label}不得重复`);
}
function safeId(value: unknown, label: string): string {
  const id = text(value, label, false, 120);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) reject('invalid_id', `${label}仅允许字母数字及 . _ : -`);
  return id;
}
function environment(value: unknown): AcceptanceEnvironment {
  if (value !== 'production' && value !== 'cds') reject('invalid_environment', '请选择正式环境或 CDS');
  return value;
}
function onlineUrl(value: unknown): string {
  const raw = text(value, '线上证据链接', false, 2_000);
  let url: URL;
  try { url = new URL(raw); } catch { return reject('invalid_evidence', '证据须为可访问的线上 HTTP(S) 链接'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || /^(127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    || host.includes(':')) reject('invalid_evidence', '证据不能使用本机、内网、文件路径或带凭据的链接');
  return url.href;
}

const builtinQuestionTypes = ['equal', 'number', 'image', 'review'] as const;
function parseDesignWay(data: unknown, project: string, version: number, ownerId?: string): DesignQuestionWay {
  const input = record(data);
  const label = (key: string, max = 1000) => text(input[key], '方式 ' + key, false, max);
  const id = safeId(input.id, '方式编号');
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 64) reject('invalid_id', '方式编号须使用小写字母、数字或短横线');
  if (designQuestionWays.some(way => way.id === id) || id === 'debt' || id === 'overview' || id === 'rules') {
    reject('duplicate_id', '请为项目方式使用独立编号');
  }
  const { on } = input;
  if (on !== undefined && on !== 'add' && on !== 'default') reject('invalid_input', '项目方式请选择默认带上或按需增加');
  const skills = record(input.skills);
  const listOfSkills = (which: 'ask' | 'answer') => list(skills[which], '技能', 10).map(value => safeId(value, '技能名称'));
  const types = list(input.types, '判法', 20).map(value => safeId(value, '判法编号'));
  if (!types.length) reject('invalid_input', '请至少指定一种判法');
  unique(types, '判法');
  return { id, name: label('name', 80), project, version, owner: ownerId ?? label('owner', 200), ask: label('ask'), what: label('what'),
    how: list(input.how, '步骤', 15).map(value => text(value, '步骤说明')), pass: label('pass'), who: label('who'), make: label('make'),
    types, on: on ?? 'add', skills: { ask: listOfSkills('ask'), answer: listOfSkills('answer') },
    ...(input.standard === undefined ? {} : { standard: label('standard') }) };
}
function parseJudgeType(value: unknown, version: number, ownerId?: string): AcceptanceJudgeType {
  const input = record(value);
  const id = safeId(input.id, '判法编号');
  if (builtinQuestionTypes.some(type => type === id)) reject('duplicate_id', '项目判法编号须区别于 CDS 自带判法');
  const { evidence } = input;
  if (evidence !== 'equal' && evidence !== 'number' && evidence !== 'review') reject('invalid_input', '请选择文字比对、数值范围或独立评判');
  return { id, name: text(input.name, '判法名称', false, 80), skill: safeId(input.skill, '证据技能'),
    evidence, description: text(input.description, '证据要求', false, 1000), version,
    owner: ownerId ?? text(input.owner, '维护人', false, 200) };
}
function parseCase(value: unknown, way?: DesignQuestionWay, judgeTypes: readonly AcceptanceJudgeType[] = []): AcceptanceCase {
  const c = record(value);
  const envs = list(c.environments, '环境', 2).map(environment);
  if (!envs.length) reject('invalid_input', '每条用例至少指定一个环境');
  unique(envs, '环境');
  const steps = list(c.steps, '步骤').map((v) => { const s = record(v); return { id: safeId(s.id, '步骤编号'), action: text(s.action, '操作'), expected: text(s.expected, '步骤预期') }; });
  const assertions = list(c.assertions, '断言').map((v): AcceptanceAssertion => {
    const a = record(v), base = { id: safeId(a.id, '断言编号'), description: text(a.description, '断言描述') };
    if (!way) return base;
    const type = safeId(a.type, '判法');
    const scoring = judgeTypes.find(row => row.id === type)?.evidence;
    if (!way.types.includes(type) || (!scoring && !builtinQuestionTypes.some(kind => type === kind))) reject('judge_type_unavailable', '请先登记并选用判定规则');
    if ((scoring ?? type) === 'number') {
      const { min, max } = record(a.standard);
      if ((min === undefined && max === undefined) || (min !== undefined && (typeof min !== 'number' || !Number.isFinite(min)))
        || (max !== undefined && (typeof max !== 'number' || !Number.isFinite(max)))
        || (typeof min === 'number' && typeof max === 'number' && min > max)) reject('invalid_input', '数值检查须声明有效范围');
      return { ...base, type, scoring, standard: { min: min as number | undefined, max: max as number | undefined } };
    }
    if ((scoring ?? type) === 'equal') {
      const expected = typeof a.expected === 'number' && Number.isFinite(a.expected) ? a.expected : text(a.expected, '预期');
      return { ...base, type, scoring, expected };
    }
    if (type === 'image') reject('invalid_input', '项目手写的检查项请选择独立评判，逐画面对图由 CDS 自动列出');
    return { ...base, type, scoring };
  });
  if (!steps.length || !assertions.length) reject('invalid_input', '用例至少需要一个操作步骤和业务断言');
  unique(steps.map((s) => s.id), '步骤编号'); unique(assertions.map((a) => a.id), '断言编号');
  if (c.criticality !== 'core' && c.criticality !== 'standard') reject('invalid_input', '重要性仅允许 core 或 standard');
  if (typeof c.evidenceRequired !== 'boolean') reject('invalid_input', '必须明确是否需要证据');
  if (c.cleanup !== 'required' && c.cleanup !== 'none') reject('invalid_input', '必须明确清理要求');
  const entryPath = text(c.entryPath, '业务入口', false, 2_000);
  if (!entryPath.startsWith('/') || entryPath.startsWith('//') || /[\r\n]/.test(entryPath)) reject('invalid_input', '业务入口须为项目内绝对路由');
  return {
    caseId: safeId(c.caseId, '用例编号'), title: text(c.title, '功能标题', false, 200), module: text(c.module, '模块', false, 100),
    criticality: c.criticality, environments: envs, breadcrumb: list(c.breadcrumb, '面包屑', 20).map((v) => text(v, '导航名称', false, 100)), entryPath,
    preconditions: list(c.preconditions, '前置条件').map((v) => text(v, '前置条件')),
    inputs: list(c.inputs, '输入').map((v) => { const i = record(v); return { name: text(i.name, '输入名称', false, 100), value: text(i.value, '输入值') }; }),
    steps, assertions, evidenceRequired: c.evidenceRequired, cleanup: c.cleanup,
    cleanupInstructions: text(c.cleanupInstructions, '清理步骤', c.cleanup === 'none'), owner: text(c.owner, '负责人', false, 200),
  };
}

function parseSubmission(value: unknown, c: AcceptanceCase): AcceptanceSubmission {
  const s = record(value);
  if (typeof s.status !== 'string' || !['pass', 'fail', 'blocked', 'not-run'].includes(s.status)) reject('invalid_result', '结果仅允许 pass、fail、blocked、not-run');
  const assertions = list(s.assertions, '断言结果').map((v) => {
    const a = record(v);
    if (typeof a.passed !== 'boolean') reject('invalid_result', '断言必须填写 passed');
    return { id: safeId(a.id, '断言编号'), passed: a.passed, actual: text(a.actual, '断言实际结果') };
  });
  unique(assertions.map((a) => a.id), '断言编号');
  if (assertions.some((a) => !c.assertions.some((expected) => expected.id === a.id))) reject('invalid_result', '不能回填模板未声明的断言');
  const evidence: AcceptanceEvidence[] = list(s.evidence, '证据', 30).map((v) => {
    const e = record(v);
    if (e.kind !== 'image' && e.kind !== 'artifact' && e.kind !== 'trace') reject('invalid_evidence', '证据类型仅允许 image、artifact、trace');
    return { kind: e.kind, url: onlineUrl(e.url), caption: text(e.caption, '证据说明', false, 1_000) };
  });
  const cleanup = record(s.cleanup);
  if (cleanup.status !== 'pass' && cleanup.status !== 'fail' && cleanup.status !== 'not-required') reject('invalid_cleanup', '清理结果无效');
  const result: AcceptanceSubmission = {
    submissionId: safeId(s.submissionId, '提交编号'), status: s.status as AcceptanceSubmission['status'], actual: text(s.actual, '实际结果或未执行原因'),
    assertions, evidence, cleanup: { status: cleanup.status, details: text(cleanup.details, '清理说明', cleanup.status === 'not-required') },
  };
  if (result.status === 'pass' && (assertions.length !== c.assertions.length || assertions.some((a) => !a.passed)
    || (c.evidenceRequired && !evidence.length) || (c.cleanup === 'required' && cleanup.status !== 'pass') || cleanup.status === 'fail')) {
    reject('incomplete_pass', '不能判通过：所有业务断言、线上证据和清理回读必须满足模板');
  }
  return result;
}

function questionId(value: unknown): string {
  const id = text(value, '检查项编号', false, 300);
  for (const segment of id.split('/')) safeId(segment, '检查项编号');
  return id;
}

function parseDesignAnswer(value: unknown, item: AcceptanceCase, commit: string, projectId: string): AcceptanceSubmission {
  if ((item.wayId === 'smoke' && item.screenId) || item.wayId === 'visual' || item.wayId === 'mece') {
    reject('program_capture_required', '这项检查使用 CDS 程序生成的证据');
  }
  const answer = record(value);
  if (Object.keys(answer).some(key => key !== 'submissionId' && key !== 'evidence')) {
    reject('evidence_only', '请只交证据，由 CDS 或另一位评审人判定');
  }
  const evidence: AcceptanceEvidence[] = list(answer.evidence, '证据', 30).map(value => {
    const row = record(value);
    if (Object.keys(row).some(key => !['kind', 'url', 'assertionId', 'commit', 'caption', 'text', 'value', 'marks'].includes(key))
      || (row.kind !== 'trace' && row.kind !== 'image' && row.kind !== 'artifact')) {
      reject('invalid_evidence', '证据格式不符合判法要求');
    }
    if (row.commit !== commit) reject('evidence_commit_mismatch', '证据须来自这次部署的提交', 409);
    if (row.text !== undefined && (typeof row.text !== 'string' || row.text.length > 8_000)) {
      reject('invalid_evidence', '实测文字须为有效文本');
    }
    if (row.value !== undefined && (typeof row.value !== 'number' || !Number.isFinite(row.value))) {
      reject('invalid_evidence', '测量证据须为有限数值');
    }
    const marks = row.marks === undefined ? undefined : list(row.marks, '标注区域', 32).map(value => {
      const { x, y, w, h } = record(value);
      if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number'
        || ![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0
        || x + w > 1 || y + h > 1) reject('invalid_evidence', '标注区域须在截图内，坐标使用 0 至 1 的比例');
      return { x, y, w, h };
    });
    const prefix = designQuestionArtifactPrefix(projectId);
    const privateArtifact = row.kind === 'image' && typeof row.url === 'string' && row.url.startsWith(prefix)
      && /^[a-z0-9-]{1,160}$/i.test(row.url.slice(prefix.length));
    return {
      kind: row.kind, caption: text(row.caption, '证据说明', false, 1_000), commit,
      assertionId: safeId(row.assertionId, '断言编号'),
      ...(row.url !== undefined ? { url: privateArtifact ? row.url as string : onlineUrl(row.url) } : {}),
      ...(typeof row.text === 'string' ? { text: row.text } : {}),
      ...(typeof row.value === 'number' ? { value: row.value } : {}),
      ...(marks ? { marks } : {}),
    };
  });
  if (evidence.length !== item.assertions.length) reject('incomplete_evidence', '每个断言都需要一份证据');
  unique(evidence.map(row => row.assertionId!), '断言证据');
  const assertions = item.assertions.map(assertion => {
    const seen = evidence.find(row => row.assertionId === assertion.id);
    if (!seen) return reject('incomplete_evidence', '证据未覆盖锁定的断言');
    const type = assertion.scoring ?? assertion.type;
    if (type === 'image') return reject('program_capture_required', '两图对比需要 CDS 程序取证');
    if (type === 'review') {
      if (seen.kind !== 'image' || !seen.url || !seen.marks?.length) return reject('invalid_evidence', '人工判定需要带标注的截图');
      return { id: assertion.id, actual: seen.caption };
    }
    if (type === 'equal') {
      const observation = typeof assertion.expected === 'number' ? seen.value : seen.text;
      if (observation === undefined || assertion.expected === undefined) return reject('invalid_evidence', '相等检查需要实际值和锁定预期');
      return { id: assertion.id, actual: String(observation), passed: observation === assertion.expected };
    }
    if (type === 'number') {
      const { min, max } = assertion.standard ?? {};
      if (seen.value === undefined || (min === undefined && max === undefined)) return reject('invalid_evidence', '数值检查需要实际数值和锁定范围');
      const passed = (min === undefined || seen.value >= min) && (max === undefined || seen.value <= max);
      return { id: assertion.id, actual: String(seen.value), passed };
    }
    return reject('judge_type_unavailable', '这种判法需要已登记的判定技能');
  });
  const status = assertions.some(row => row.passed === undefined) ? 'judging'
    : assertions.every(row => row.passed) ? 'pass' : 'fail';
  return { submissionId: safeId(answer.submissionId, '提交编号'), status,
    actual: assertions.map(row => row.actual).join(' · '), assertions, evidence, cleanup: { status: 'not-required', details: '' } };
}

function ownResult(results: AcceptanceTask['results'], caseId: string) {
  return Object.prototype.hasOwnProperty.call(results, caseId) ? results[caseId] : undefined;
}

export function acceptanceSummary(cases: AcceptanceCase[], results: AcceptanceTask['results']): AcceptanceSummary {
  const summary: AcceptanceSummary = { planned: cases.length, executed: 0, pass: 0, fail: 0, blocked: 0, notRun: 0, flaky: 0, gate: 'fail' };
  for (const c of cases) {
    const result = ownResult(results, c.caseId);
    if (!result || result.status === 'not-run') summary.notRun++;
    else if (result.status === 'blocked') summary.blocked++;
    else if (result.status === 'judging' || result.status === 'returned') summary[result.status] = (summary[result.status] ?? 0) + 1;
    else { summary.executed++; summary[result.status]++; }
    if (result?.flaky) summary.flaky++;
  }
  if (summary.planned > 0 && summary.pass === summary.planned && !summary.flaky) summary.gate = 'pass';
  return summary;
}

interface Slice { templates: AcceptanceTemplate[]; tasks: StoredAcceptanceTask[] }
/** 一次修改的草稿：列表是浅拷贝，只有 task() 取过的任务才复制，其余与已提交版本共用，不能直接改。 */
interface Draft extends Slice { edited: Set<string> }
// 每轮验收单独存一条，Mongo 单文档上限 16 MiB，留出余量。
const taskLimit = 8 * 1024 * 1024;
// 分表存储时只限总量，防止常驻内存无限增长。单文档和文件存储仍和其他配置挤在一起，沿用原来的上限。
const splitLimit = 256 * 1024 * 1024, sharedLimit = 4 * 1024 * 1024;
const sizes = new WeakMap<object, number>();
/** 已提交的任务和清单不会再改，大小按对象记一次即可。 */
function storedSize(value: object): number {
  let size = sizes.get(value);
  if (size === undefined) { size = Buffer.byteLength(JSON.stringify(value)); sizes.set(value, size); }
  return size;
}
const sumSize = (rows: readonly object[]) => rows.reduce((total, row) => total + storedSize(row), 0);
interface Authority { queue: Promise<unknown>; committed: Slice; persistenceError: boolean; lastReconcileAt?: string; lastReconcileOk?: boolean; reaperStartedAt?: string; reconcileStaleMs?: number }
const authorities = new WeakMap<StateService, Authority>();

/** 单 CDS 权威进程的互斥队列；不是跨进程/多副本分布式锁。 */
export class AcceptanceTaskService {
  private readonly authority: Authority;
  private readonly now: () => Date;
  private readonly leaseMs: number;
  constructor(private readonly state: StateService, options: { now?: () => Date; leaseMs?: number } = {}) {
    this.now = options.now ?? (() => new Date()); this.leaseMs = options.leaseMs ?? 5 * 60_000;
    let authority = authorities.get(state);
    if (!authority) {
      authority = { queue: Promise.resolve(), committed: structuredClone({ templates: state.getState().acceptanceTemplates ?? [], tasks: state.getState().acceptanceTasks ?? [] }), persistenceError: false };
      authorities.set(state, authority);
    }
    this.authority = authority;
  }
  private async mutate<T>(fn: (slice: Draft) => T | Promise<T>): Promise<T> {
    const work = this.authority.queue.then(async () => {
      const committed = this.authority.committed;
      const slice: Draft = { templates: [...committed.templates], tasks: [...committed.tasks], edited: new Set() };
      const result = await fn(slice);
      const before = new Map(committed.tasks.map(task => [task.id, task]));
      const changed = slice.tasks.filter(task => {
        const previous = before.get(task.id);
        return previous !== task && (!previous || JSON.stringify(previous) !== JSON.stringify(task));
      });
      const templatesChanged = slice.templates.length !== committed.templates.length;
      const retry = this.authority.persistenceError;
      if (!retry && !changed.length && !templatesChanged) return structuredClone(result);
      const full = changed.find(task => storedSize(task) > taskLimit);
      if (full) reject('acceptance_capacity', '这一轮验收的记录达到单轮上限，请新建一轮；历史不会自动删除', 503);
      const split = this.state.getBackingStore().kind === 'mongo-split';
      const templateSize = sumSize(slice.templates), taskSize = sumSize(slice.tasks);
      if (templateSize > sharedLimit || (split ? taskSize > splitLimit : taskSize + templateSize > sharedLimit)) {
        reject('acceptance_capacity', '验收记录达到当前持久层容量，请由管理员扩容；历史不会自动删除', 503);
      }
      // 上次没存成时范围不可信，整体重写一遍；平时只写变动的那几条。
      const scope = retry ? undefined : { taskIds: changed.map(task => task.id), templates: templatesChanged };
      try { await this.state.persistAcceptanceState(slice.templates, slice.tasks, scope); this.authority.persistenceError = false; }
      catch { this.authority.persistenceError = true; reject('acceptance_storage', '验收状态未可靠保存，请恢复持久层后重试；本次未返回领取票据', 503); }
      this.authority.committed = { templates: slice.templates, tasks: slice.tasks };
      return structuredClone(result);
    });
    this.authority.queue = work.catch(() => {});
    return work;
  }
  private task(slice: Slice | Draft, id: string): StoredAcceptanceTask {
    const at = slice.tasks.findIndex((t) => t.id === id);
    if (at < 0) reject('task_not_found', '验收任务不存在', 404);
    if ('edited' in slice && !slice.edited.has(id)) {
      slice.tasks[at] = structuredClone(slice.tasks[at]);
      slice.edited.add(id);
    }
    return slice.tasks[at];
  }
  private publicTask(t: StoredAcceptanceTask): AcceptanceTask {
    const { leaseTokenHash: _hash, leaseActorId: _identity, leaseGeneration: _generation, ...task } = structuredClone(t);
    return task;
  }
  private requireLease(t: StoredAcceptanceTask, token: unknown, actorId?: string): void {
    if (t.designId && actorId !== undefined && actorId !== t.leaseActorId) reject('actor_mismatch', '请使用领取本轮的检查身份', 403);
    if (t.status !== 'running') reject('task_not_running', '任务未执行或已冻结，不能继续回填', 409);
    const supplied = typeof token === 'string' ? createHash('sha256').update(token).digest('hex') : '';
    if (!t.lease || !t.leaseTokenHash || this.now().getTime() >= Date.parse(t.lease.expiresAt)
      || supplied.length !== t.leaseTokenHash.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(t.leaseTokenHash))) {
      reject('lease_invalid', '领取租约已失效，请重新领取；旧执行者不能覆盖新结果', 409);
    }
  }
  listTemplates(projectId: string): AcceptanceTemplate[] { return structuredClone(this.authority.committed.templates.filter((t) => t.projectId === projectId)); }
  getTemplate(id: string, version?: number): AcceptanceTemplate {
    const revisions = this.authority.committed.templates.filter((t) => t.id === id && (version === undefined || t.version === version));
    const t = revisions.sort((a, b) => b.version - a.version)[0];
    if (!t) reject('template_not_found', '测试清单不存在或版本无效', 404);
    return structuredClone(t);
  }
  listTasks(projectId: string): AcceptanceTask[] { return this.authority.committed.tasks.filter((t) => t.projectId === projectId).map((t) => this.publicTask(t)); }
  getTask(id: string): AcceptanceTask { return this.publicTask(this.task(this.authority.committed, id)); }
  designTaskProject(id: string): string | undefined {
    return this.authority.committed.tasks.find(task => task.id === id && task.designId)?.projectId;
  }
  designWrongQuestions(projectId: string, designId: string, runTasks: Set<string>) {
    const wrong = new Map<string, number>();
    for (const task of this.authority.committed.tasks) {
      if (task.projectId !== projectId || task.designId !== designId || !task.version || !runTasks.has(task.id)) continue;
      for (const result of Object.values(task.results)) {
        if (result.status === 'fail' || result.attempts.some(attempt => attempt.status === 'fail')
          || result.events?.some(event => event.type === 'judge' && event.note.startsWith('没通过。'))) {
          wrong.set(result.caseId, Math.min(task.version, wrong.get(result.caseId) ?? task.version));
        }
      }
    }
    return wrong;
  }
  async publishTemplate(value: unknown, actorId?: string): Promise<AcceptanceTemplate> {
    const input = record(value), projectId = text(input.projectId, '项目', false, 120);
    if (!this.state.getProject(projectId)) reject('project_not_found', '项目不存在', 404);
    return this.mutate((slice) => {
      let id = `atpl_${randomUUID()}`, version = 1;
      if (input.templateId !== undefined) {
        id = safeId(input.templateId, '模板编号');
        const latest = slice.templates.filter((t) => t.id === id).sort((a, b) => b.version - a.version)[0];
        if (!latest || latest.projectId !== projectId) reject('template_not_found', '该项目内没有此模板', 404);
        if (input.expectedVersion !== latest.version) reject('version_conflict', '模板已有新版本，请重新读取后发布', 409);
        version = latest.version + 1;
      }
      const history = slice.templates.filter(row => row.projectId === projectId && row.id === id);
      const existingWay = history[0]?.designWay;
      const now = this.now().toISOString();
      const way = input.designWay === undefined ? undefined : parseDesignWay(input.designWay, projectId, version, actorId);
      if (existingWay && way?.id !== existingWay.id) reject('invalid_input', '续版须使用原方式编号');
      if (way && slice.templates.some(row => row.projectId === projectId && row.id !== id && row.designWay?.id === way.id)) reject('duplicate_id', '请在原验收方式上续版');
      const types = input.judgeTypes === undefined ? [] : list(input.judgeTypes, '项目判法', 20).map(value => parseJudgeType(value, version, actorId));
      unique(types.map(row => row.id), '判法编号');
      const externalTypes = slice.templates.filter(row => row.projectId === projectId && row.id !== id)
        .sort((a, b) => b.version - a.version).flatMap(row => row.judgeTypes ?? []);
      if (types.some(type => externalTypes.some(row => row.id === type.id))) reject('duplicate_id', '项目判法已有维护模板，请在原模板续版');
      const knownTypes = [...types, ...externalTypes];
      if (way?.types.some(type => !builtinQuestionTypes.some(row => row === type) && !knownTypes.some(row => row.id === type))) {
        reject('judge_type_unavailable', '方式引用了尚未登记的判法');
      }
      const cases = list(input.cases ?? (way || types.length ? [] : undefined), '用例').map(value => parseCase(value, way, knownTypes));
      if (!cases.length && !way && !types.length) reject('invalid_input', '测试清单不能为空');
      unique(cases.map(c => c.caseId), '用例编号');
      if (way) {
        const previous = history.at(-1)?.designWay;
        const change = input.note === undefined ? undefined : text(input.note, '方式版本说明', false, 1000);
        const note = change ?? (previous ? (previous.standard !== way.standard ? '更新验收标准' :
          JSON.stringify(previous.skills) !== JSON.stringify(way.skills) ? '更新列检查项或查的技能' : '更新方式或检查项') : '登记验收方式');
        way.history = [...(previous?.history ?? []), { version, at: now, by: way.owner, note }];
      }
      const template: AcceptanceTemplate = { id, projectId, title: text(input.title, '清单名称', false, 200), description: text(input.description, '清单说明', true), version, cases, createdAt: now,
        ...(way ? { designWay: way } : {}), ...(types.length ? { judgeTypes: types } : {}) };
      slice.templates.push(template); return template;
    });
  }
  async createTask(value: unknown): Promise<AcceptanceTask> {
    const input = record(value), projectId = text(input.projectId, '项目', false, 120), env = environment(input.environment);
    if (!this.state.getProject(projectId)) reject('project_not_found', '项目不存在', 404);
    return this.mutate((slice) => {
      const template = slice.templates.filter((t) => t.id === input.templateId && t.projectId === projectId && (input.templateVersion === undefined || t.version === input.templateVersion)).sort((a, b) => b.version - a.version)[0];
      if (!template) reject('template_not_found', '该项目的测试清单或版本不存在', 404);
      const ids = input.caseIds === undefined ? undefined : list(input.caseIds, '执行用例').map((v) => safeId(v, '用例编号'));
      if (ids) unique(ids, '用例编号');
      const cases = template.cases.filter((c) => c.environments.includes(env) && (!ids || ids.includes(c.caseId)));
      if (!cases.length || (ids && cases.length !== ids.length)) reject('invalid_scope', '执行范围为空或包含不适用当前环境的用例');
      const now = this.now().toISOString();
      const task: StoredAcceptanceTask = {
        id: `atask_${randomUUID()}`, projectId, templateId: template.id, templateVersion: template.version,
        title: text(input.title, '任务名称', true, 200) || template.title, environment: env,
        ...(input.observedVersion ? { observedVersion: text(input.observedVersion, '实际观察版本', false, 200) } : {}),
        templateSnapshot: structuredClone(template), cases: structuredClone(cases), results: {}, status: 'pending', leaseGeneration: 0,
        summary: acceptanceSummary(cases, {}), createdAt: now, updatedAt: now,
      };
      slice.tasks.push(task); return this.publicTask(task);
    });
  }
  async ensureDesignTask(input: DesignAcceptanceTaskInput): Promise<AcceptanceTask> {
    const { id, projectId, designId, version, upgradeId, commit, scope, cases, title, actorId } = input;
    safeId(id, '任务编号'); safeId(designId, '稿件编号');
    if (!this.state.getProject(projectId)) reject('project_not_found', '项目不存在', 404);
    if (!Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9]{40,64}$/.test(commit) || !upgradeId || !actorId
      || (scope !== 'all' && scope !== 'changed') || cases.length === 0 || cases.length > 5_000) {
      reject('invalid_design_round', '请锁定有效的稿件版本、实施轮次、部署和检查项');
    }
    unique(cases.map(item => questionId(item.caseId)), '检查项编号');
    for (const item of cases) {
      unique(item.assertions.map(assertion => safeId(assertion.id, '断言编号')), '断言编号');
      if (!item.assertions.length || item.assertions.length > 30) reject('invalid_question', '检查项须包含一个或多个可核对的断言');
    }
    return this.mutate(slice => {
      const existing = slice.tasks.find(task => task.id === id);
      if (existing) {
        if (existing.projectId !== projectId || existing.designId !== designId || existing.version !== version
          || existing.upgradeId !== upgradeId || existing.commit !== commit || existing.scope !== scope
          || JSON.stringify(existing.cases) !== JSON.stringify(cases) || JSON.stringify(existing.ways) !== JSON.stringify(input.ways)
          || JSON.stringify(existing.carryFrom) !== JSON.stringify(input.carryFrom)) {
          reject('design_round_conflict', '验收轮次已锁定到其他检查项或部署', 409);
        }
        return this.publicTask(existing);
      }
      const now = this.now().toISOString();
      const template: AcceptanceTemplate = { id: 'design-' + designId, projectId, title,
        description: '设计稿验收', version, cases: [], createdAt: now };
      const task: StoredAcceptanceTask = { id, projectId, templateId: template.id, templateVersion: template.version, title,
        templateSnapshot: template, designId, version, upgradeId, commit, scope, environment: 'cds',
        observedVersion: commit, startedBy: actorId, ...(input.actorLabel ? { startedByLabel: input.actorLabel } : {}),
        cases, ...(input.ways ? { ways: input.ways } : {}),
        ...(input.carryFrom ? { carryFrom: input.carryFrom } : {}), results: {}, status: 'pending', leaseGeneration: 0,
        summary: acceptanceSummary(cases, {}), createdAt: now, updatedAt: now };
      slice.tasks.push(task);
      return this.publicTask(task);
    });
  }
  async claim(id: string, agentName: unknown, actorId?: string): Promise<{ task: AcceptanceTask; leaseToken: string }> {
    const agent = text(agentName, '执行智能体', false, 200);
    return this.mutate((slice) => {
      const t = this.task(slice, id);
      if (t.designId && !actorId) reject('actor_required', '请使用已授权的检查身份', 403);
      if (t.status === 'completed' || t.status === 'cancelled') reject('task_frozen', '任务已结束，不能领取', 409);
      if (t.lease && Date.parse(t.lease.expiresAt) > this.now().getTime()) reject('task_claimed', '其他智能体仍在执行，请等待租约释放', 409);
      const token = randomBytes(32).toString('base64url');
      t.leaseGeneration++;
      t.lease = { agentName: agent, expiresAt: new Date(this.now().getTime() + this.leaseMs).toISOString(), generation: t.leaseGeneration };
      t.leaseTokenHash = createHash('sha256').update(token).digest('hex');
      if (t.designId) t.leaseActorId = actorId;
      t.status = 'running'; t.updatedAt = this.now().toISOString();
      return { task: this.publicTask(t), leaseToken: token };
    });
  }
  async heartbeat(id: string, token: unknown, actorId?: string): Promise<AcceptanceTask> {
    return this.mutate((slice) => { const t = this.task(slice, id); this.requireLease(t, token, actorId); t.lease!.expiresAt = new Date(this.now().getTime() + this.leaseMs).toISOString(); t.updatedAt = this.now().toISOString(); return this.publicTask(t); });
  }
  async release(id: string, token: unknown, actorId?: string): Promise<AcceptanceTask> {
    return this.mutate((slice) => { const t = this.task(slice, id); this.requireLease(t, token, actorId); delete t.lease; delete t.leaseTokenHash; delete t.leaseActorId; t.status = 'pending'; t.updatedAt = this.now().toISOString(); return this.publicTask(t); });
  }
  async submit(id: string, caseId: string, token: unknown, value: unknown, actorId?: string, actorLabel?: string): Promise<AcceptanceTask> {
    return this.mutate((slice) => {
      const t = this.task(slice, id); this.requireLease(t, token);
      if (t.designId && (!actorId || actorId !== t.leaseActorId)) reject('actor_mismatch', '请使用领取本轮的检查身份', 403);
      const c = t.cases.find((c) => c.caseId === caseId);
      if (!c) reject('case_not_found', '用例不在本任务执行范围', 404);
      const submission = t.designId ? parseDesignAnswer(value, c, t.commit!, t.projectId) : parseSubmission(value, c);
      const previous = ownResult(t.results, caseId);
      const existing = Object.values(t.results).flatMap((r) => r.attempts.map((attempt) => ({ caseId: r.caseId, attempt }))).find((r) => r.attempt.submissionId === submission.submissionId);
      if (existing) {
        const { submittedAt: _time, submittedBy, submittedByLabel: _label, ...original } = existing.attempt;
        if (existing.caseId !== caseId || (t.designId && submittedBy !== actorId)
          || JSON.stringify(original) !== JSON.stringify(submission)) reject('submission_conflict', '此提交编号已用于不同结果，请勿覆盖历史', 409);
        return this.publicTask(t);
      }
      const failedAttempts = previous?.attempts.filter((attempt) => attempt.status === 'fail').length ?? 0;
      if (t.designId && previous && previous.status !== 'not-run' && previous.status !== 'fail') {
        reject('question_locked', '这项检查正在等待判定或退回处理', 409);
      }
      if (!t.designId && previous && (failedAttempts >= 2 || previous.status === 'pass')) reject('retry_exhausted', '每条失败最多重试一次，通过结果不能改写', 409);
      const attempt = { ...submission, submittedAt: this.now().toISOString(),
        ...(t.designId ? { submittedBy: actorId, submittedByLabel: actorLabel ?? t.lease?.agentName } : {}) };
      const attempts = [...(previous?.attempts ?? []), attempt];
      t.results[caseId] = { ...attempt, caseId, attempts, events: previous?.events,
        flaky: !t.designId && failedAttempts > 0 && attempt.status === 'pass' };
      t.summary = acceptanceSummary(t.cases, t.results); t.updatedAt = this.now().toISOString();
      return this.publicTask(t);
    });
  }

  async recordDesignProgramAnswers(id: string, commit: string, answers: DesignProgramAnswer[]) {
    return this.mutate(slice => {
      const task = this.task(slice, id);
      if (!task.designId || task.commit !== commit) reject('evidence_commit_mismatch', '证据须来自这次部署的提交', 409);
      if (task.status === 'completed' || task.status === 'cancelled') return this.publicTask(task);
      const at = this.now().toISOString();
      let changed = false;
      const cases = new Map(task.cases.map(item => [item.caseId, item]));
      for (const answer of answers) {
        const item = cases.get(answer.caseId);
        const previous = ownResult(task.results, answer.caseId);
        if (!item || previous && previous.status !== 'not-run' || answer.versus !== previous?.versus) continue;
        const ids = new Set(answer.assertions.map(assertion => assertion.id));
        const source = answer.from && task.carryFrom?.taskId === answer.from.taskId && task.carryFrom.version === answer.from.version
          && task.carryFrom.items.includes(item.caseId) ? this.task(this.authority.committed, answer.from.taskId) : undefined;
        const prior = source && source.projectId === task.projectId && source.designId === task.designId
          && item.wayId === 'human' ? ownResult(source.results, item.caseId) : undefined;
        const reviewed = prior?.status === 'pass' && prior.judgedBy && prior.judgedBy !== prior.submittedBy && prior.judgedAt ? prior : undefined;
        const comparisonReview = answer.comparisonReview;
        const reviewable = comparisonReview?.capturedBy && item.assertions.length === 1 && (comparisonReview.kind === 'visual'
          ? item.wayId === 'visual' && item.assertions[0].type === 'number' && answer.evidence.length === 2
            && answer.evidence.every(evidence => evidence.kind === 'image' && evidence.assertionId === item.assertions[0].id
              && evidence.url?.startsWith(designQuestionArtifactPrefix(task.projectId)))
          : item.wayId === 'compare' && item.assertions[0].type === 'image'
            && answer.evidence.some(evidence => evidence.kind === 'image' && evidence.url && evidence.commit === commit));
        if (answer.assertions.length !== item.assertions.length || ids.size !== item.assertions.length
          || item.assertions.some(assertion => !ids.has(assertion.id) || (assertion.scoring ?? assertion.type) === 'review' && !reviewed)
          || (comparisonReview ? !reviewable || answer.assertions.some(assertion => assertion.passed !== undefined)
            : answer.assertions.some(assertion => typeof assertion.passed !== 'boolean'))
          || answer.evidence.some(evidence => evidence.commit !== commit)
          || item.assertions.some(assertion => !answer.evidence.some(evidence => evidence.assertionId === assertion.id))) {
          reject('incomplete_evidence', '程序结果必须覆盖每个锁定断言并附本次部署的证据');
        }
        const submissionId = 'program-' + createHash('sha256')
          .update(JSON.stringify([item.caseId, answer.sourceId, previous?.events?.at(-1)])).digest('hex');
        const attempt = { submissionId, actual: answer.assertions.map(assertion => assertion.actual).join(' · '),
          status: comparisonReview ? 'judging' as const : answer.assertions.every(assertion => assertion.passed) ? 'pass' as const : 'fail' as const,
          assertions: answer.assertions, evidence: answer.evidence, cleanup: { status: 'not-required' as const, details: '' },
          submittedBy: 'cds:program', submittedByLabel: 'CDS 自动', submittedAt: at,
          ...(comparisonReview ? { comparisonReview } : {}),
          ...(reviewed ? { judgedBy: reviewed.judgedBy, judgedByLabel: reviewed.judgedByLabel, judgedAt: reviewed.judgedAt, judgeNote: reviewed.judgeNote } : {}) };
        task.results[item.caseId] = { ...attempt, attempts: [...(previous?.attempts ?? []), attempt], caseId: item.caseId,
          flaky: false, events: previous?.events, versus: previous?.versus, ...(answer.from && attempt.status === 'pass' ? { from: answer.from } : {}) };
        if (answer.from && attempt.status === 'pass') task.carried = { ...task.carried, [item.caseId]: answer.from };
        changed = true;
      }
      if (!changed) return this.publicTask(task);
      task.summary = acceptanceSummary(task.cases, task.results);
      task.updatedAt = at;
      return this.publicTask(task);
    });
  }

  async recordDesignReplay(id: string, replay: NonNullable<AcceptanceTask['replay']>) {
    return this.mutate(slice => {
      const task = this.task(slice, id);
      if (!task.designId || task.status === 'cancelled' || (replay.finishedAt && task.replay?.id !== replay.id)) return;
      task.replay = replay;
    });
  }

  async sealDesignTask(id: string, commit: string) {
    return this.mutate(slice => {
      const task = this.task(slice, id);
      if (!task.designId || task.commit !== commit || task.status === 'cancelled' || task.summary.gate !== 'pass') {
        reject('questions_pending', '还有锁定的检查项未通过，请查完、判定并处理退回后签收', 409);
      }
      if (task.status === 'completed') return;
      task.status = 'completed';
      task.completedAt = task.updatedAt = this.now().toISOString();
      delete task.lease;
      delete task.leaseTokenHash;
      delete task.leaseActorId;
    });
  }

  private async editDesignResult(id: string, caseId: string, actorId: string,
    edit: (task: StoredAcceptanceTask, item: AcceptanceCase, previous: AcceptanceCaseResult | undefined, at: string) => AcceptanceCaseResult,
    requestId?: string) {
    return this.mutate(slice => {
      const task = this.task(slice, id);
      if (!task.designId || !actorId || task.status === 'completed' || task.status === 'cancelled') {
        reject('task_frozen', '请选择可操作的设计验收任务', 409);
      }
      const item = task.cases.find(row => row.caseId === caseId);
      if (!item) return reject('case_not_found', '检查项不在当前轮次', 404);
      const previous = ownResult(task.results, caseId);
      if (requestId && previous?.events?.some(event => event.requestId === requestId && event.by === actorId)) return this.publicTask(task);
      const at = this.now().toISOString();
      const updated = edit(task, item, previous, at);
      const event = updated.events?.at(-1);
      if (event && requestId) event.requestId = requestId;
      task.results[caseId] = updated;
      task.summary = acceptanceSummary(task.cases, task.results);
      task.updatedAt = at;
      return this.publicTask(task);
    });
  }

  async judgeDesignCase(id: string, caseId: string, actorId: string, state: 'pass' | 'fail', note: unknown, requestId?: string, actorLabel?: string) {
    const explanation = text(note, '判定理由', false, 2_000);
    if (state !== 'pass' && state !== 'fail') reject('invalid_result', '请选择通过或没通过');
    return this.editDesignResult(id, caseId, actorId, (_task, item, previous, at) => {
      if (previous?.status !== 'judging' || !previous.evidence.length) return reject('evidence_missing', '请先取得这项检查的证据', 409);
      if (!previous.submittedBy || previous.submittedBy === actorId || previous.comparisonReview?.capturedBy === actorId) {
        return reject('self_review', '请由另一位评审人判定', 403);
      }
      const assertions = previous.assertions.map(assertion => previous.comparisonReview
        || item.assertions.some(row => row.id === assertion.id && (row.scoring ?? row.type) === 'review')
        ? { ...assertion, passed: state === 'pass', actual: previous.comparisonReview ? assertion.actual : explanation } : assertion);
      return { ...previous, assertions, status: assertions.every(row => row.passed) ? 'pass' : 'fail',
        judgedBy: actorId, judgedByLabel: actorLabel, judgedAt: at, judgeNote: explanation,
        events: [...(previous.events ?? []), { type: 'judge', by: actorId, at, note: (state === 'pass' ? '通过。' : '没通过。') + explanation }] };
    }, requestId);
  }

  async returnDesignCase(id: string, caseId: string, actorId: string, reason: unknown, requestId?: string) {
    const explanation = text(reason, '退回原因', false, 2_000);
    return this.editDesignResult(id, caseId, actorId, (task, item, previous, at) => {
      if (previous?.status === 'returned') return reject('question_returned', '这项已退回，等列检查项的人处理', 409);
      const result: AcceptanceCaseResult = previous ?? { submissionId: '', caseId: item.caseId, status: 'not-run', actual: '', assertions: [], evidence: [], attempts: [],
        submittedAt: at, flaky: false, cleanup: { status: 'not-required' as const, details: '' } };
      if (task.carried) delete task.carried[caseId];
      return { ...result, from: undefined, status: 'returned', actual: explanation,
        events: [...(result.events ?? []), { type: 'return', by: actorId, at, note: explanation }] };
    }, requestId);
  }

  async reaskDesignCase(id: string, caseId: string, actorId: string, note: unknown, requestId?: string) {
    const explanation = text(note, '重查说明', false, 2_000);
    return this.editDesignResult(id, caseId, actorId, (task, item, previous, at) => {
      if (previous?.status !== 'returned') return reject('question_not_returned', '请选择已退回的检查项', 409);
      if (actorId !== task.startedBy && actorId !== item.owner) return reject('asker_required', '请由列检查项的人处理退回', 403);
      return { submissionId: '', caseId, status: 'not-run', actual: '', assertions: [], evidence: [],
        attempts: previous.attempts, submittedAt: at, flaky: false, cleanup: { status: 'not-required', details: '' },
        events: [...(previous.events ?? []), { type: 'reask', by: actorId, at, note: explanation }] };
    }, requestId);
  }
  async changeDesignComparison(id: string, caseId: string, actorId: string, versus: AcceptanceComparison, requestId: string) {
    return this.editDesignResult(id, caseId, actorId, (task, item, previous, at) => {
      if (item.assertions[0].type !== 'image') reject('invalid_question', '请选择对照图片的检查项');
      if (previous?.status === 'returned') reject('question_returned', '退回的检查项先由列检查项的人处理', 409);
      if (task.carried) delete task.carried[caseId];
      return { submissionId: '', caseId, status: 'not-run', actual: '', assertions: [], evidence: [],
        attempts: previous?.attempts ?? [], submittedAt: at, flaky: false, cleanup: { status: 'not-required', details: '' }, versus,
        events: [...(previous?.events ?? []), { type: 'versus', by: actorId, at, note: versus }] };
    }, requestId);
  }
  async complete(id: string, token: unknown, actorId?: string): Promise<AcceptanceTask> {
    return this.mutate(slice => {
      const t = this.task(slice, id);
      this.requireLease(t, token, actorId);
      t.summary = acceptanceSummary(t.cases, t.results);
      if (t.designId && t.summary.notRun) reject('questions_pending', '还有检查项缺少本次部署的证据', 409);
      const at = this.now().toISOString();
      const awaitingReview = t.designId && Boolean(t.summary.judging || t.summary.returned);
      t.status = awaitingReview ? 'pending' : 'completed';
      if (!awaitingReview) t.completedAt = at;
      t.updatedAt = at;
      delete t.lease;
      delete t.leaseTokenHash;
      delete t.leaseActorId;
      return this.publicTask(t);
    });
  }
  async cancel(id: string, token?: unknown, actorId?: string): Promise<AcceptanceTask> {
    return this.mutate((slice) => {
      const t = this.task(slice, id);
      if (t.status === 'completed') reject('task_frozen', '已完成任务不可取消', 409);
      if (t.status === 'running') this.requireLease(t, token, actorId);
      t.status = 'cancelled'; t.updatedAt = this.now().toISOString(); delete t.lease; delete t.leaseTokenHash;
      return this.publicTask(t);
    });
  }
  async reconcileExpiredLeases(): Promise<number> {
    try {
      const count = await this.mutate((slice) => {
        let count = 0;
        const expired = slice.tasks.filter((t) => t.status === 'running' && t.lease && Date.parse(t.lease.expiresAt) <= this.now().getTime());
        for (const { id } of expired) {
          const t = this.task(slice, id);
          delete t.lease; delete t.leaseTokenHash; t.status = 'pending'; t.updatedAt = this.now().toISOString(); count++;
        }
        return count;
      });
      this.authority.lastReconcileOk = true; this.authority.lastReconcileAt = this.now().toISOString(); return count;
    } catch (error) { this.authority.lastReconcileOk = false; this.authority.lastReconcileAt = this.now().toISOString(); throw error; }
  }
  setReaperActive(active: boolean, intervalMs = 30_000): void {
    this.authority.reaperStartedAt = active ? this.now().toISOString() : undefined;
    this.authority.reconcileStaleMs = intervalMs * 3;
  }
  health(projectId?: string) {
    const expiredLeases = this.authority.committed.tasks.filter((t) => (!projectId || t.projectId === projectId) && t.lease && Date.parse(t.lease.expiresAt) <= this.now().getTime()).length;
    const last = this.authority.lastReconcileAt ?? this.authority.reaperStartedAt;
    const reconcileStale = Boolean(this.authority.reaperStartedAt && last && this.now().getTime() - Date.parse(last) > this.authority.reconcileStaleMs!);
    return { ok: !this.authority.persistenceError && this.authority.lastReconcileOk !== false && !reconcileStale, authority: 'single-process', persistenceOk: !this.authority.persistenceError, reaperRunning: Boolean(this.authority.reaperStartedAt), reconcileStale, lastReconcileAt: this.authority.lastReconcileAt, lastReconcileOk: this.authority.lastReconcileOk, expiredLeases };
  }
  matrix(projectId: string, templateId?: string, env?: AcceptanceEnvironment) {
    const tasks = this.listTasks(projectId).filter((t) => (!templateId || t.templateId === templateId) && (!env || t.environment === env)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const caseMap = new Map<string, { templateId: string; testcase: AcceptanceCase }>();
    for (const t of tasks) for (const c of t.cases) caseMap.set(JSON.stringify([t.templateId, c.caseId]), { templateId: t.templateId, testcase: c });
    return {
      tasks: tasks.map(({ id, title, environment, summary, createdAt, report, templateVersion, status }) => ({ id, title, environment, summary, createdAt, report, templateVersion, status })),
      rows: [...caseMap.values()].map(({ templateId, testcase: c }) => ({
        templateId, caseId: c.caseId, title: c.title, module: c.module, criticality: c.criticality,
        cells: tasks.map((t) => {
          const applicable = t.templateId === templateId && t.cases.some((entry) => entry.caseId === c.caseId);
          const result = applicable ? ownResult(t.results, c.caseId) : undefined;
          return { taskId: t.id, status: result?.status ?? 'not-run', flaky: result?.flaky ?? false, evidence: result?.evidence ?? [], applicable };
        }),
      })),
    };
  }
  reportSource(id: string): AcceptanceReportSource {
    const task = this.getTask(id);
    if (task.status !== 'completed') reject('task_incomplete', '请先结束逐项验收，再生成报告', 409);
    const escape = (value: string) => value.replace(/[\\`*_{}\[\]<>#|]/g, '\\$&').replace(/[\r\n]+/g, ' ');
    const s = task.summary, verdict = s.fail ? 'fail' : s.blocked || s.notRun || s.flaky ? 'conditional' : 'pass';
    const evidence = task.cases.flatMap((c) => ownResult(task.results, c.caseId)?.attempts.flatMap((a) => a.evidence.filter(row => row.url !== undefined)) ?? []);
    const defectCounts = { p0: 0, p1: 0 };
    for (const c of task.cases) if (ownResult(task.results, c.caseId)?.status === 'fail') defectCounts[c.criticality === 'core' ? 'p0' : 'p1']++;
    const title = `功能验收 · ${task.title} / ${task.environment} · ${task.completedAt!.slice(0, 10)}`;
    const lines = [
      `# ${escape(title)}`, '', '## 老板决策卡', '',
      `任务：${task.id}；清单：${task.templateId}；模板版本：${task.templateVersion}；环境：${task.environment}。`,
      `观察到的部署版本：${escape(task.observedVersion ?? '未记录；正式环境按当前线上执行，不要求特定分支或发布')}。`,
      `计划 ${s.planned}，执行 ${s.executed}，通过 ${s.pass}，失败 ${s.fail}，阻塞 ${s.blocked}，未执行 ${s.notRun}，不稳定 ${s.flaky}。`,
      `业务结论：${s.gate}。报告交付：pending，尚未完成线上归档与 verify-open；不得据此宣称允许发布。`, '',
      '## 验收结果矩阵', '', '| caseId | 重要功能 | 结果 | 不稳定 | 清理 |', '|---|---|---|---|---|',
      ...task.cases.map((c) => { const r = ownResult(task.results, c.caseId); return `| ${c.caseId} | ${escape(c.title)} | ${r?.status ?? 'not-run'} | ${r?.flaky ? '是' : '否'} | ${r?.cleanup.status ?? '未回填'} |`; }),
      '', '## 逐项执行与证据', '',
    ];
    for (const c of task.cases) {
      const result = ownResult(task.results, c.caseId);
      lines.push(`### ${c.caseId} ${escape(c.title)}`, '', `模块：${escape(c.module)}；负责人：${escape(c.owner)}；面包屑：${c.breadcrumb.map(escape).join(' → ')}；业务路径：${escape(c.entryPath)}。`,
        `前置条件：${c.preconditions.map(escape).join('；') || '无'}。`, `输入：${c.inputs.map((i) => `${escape(i.name)}=${escape(i.value)}`).join('；') || '无'}。`,
        ...c.steps.map((step, i) => `${i + 1}. ${escape(step.action)}；预期：${escape(step.expected)}`), '',
        `当前结果：${result?.status ?? 'not-run'}；实际：${escape(result?.actual ?? '执行者未回填，不能认为功能通过')}。`,
        `清理要求：${escape(c.cleanupInstructions || '无需清理')}；回读：${escape(result?.cleanup.details ?? '未回填')}。`,
        ...c.assertions.map((assertion) => { const actual = result?.assertions.find((a) => a.id === assertion.id); return `- 断言 ${assertion.id}：${escape(assertion.description)}；${actual ? `${actual.passed ? 'pass' : 'fail'} / ${escape(actual.actual)}` : '未回填'}`; }), '',
      );
      for (const [index, attempt] of (result?.attempts ?? []).entries()) {
        lines.push(`尝试 ${index + 1}：${attempt.status}；${attempt.submittedAt}；${escape(attempt.actual)}。`,
          ...attempt.evidence.map(e => e.url ? `- [${escape(e.caption)}](${e.url})（${e.kind}）`
            : `- ${escape(e.caption)}：${escape(String(e.text ?? e.value ?? ''))}`));
      }
      if (c.evidenceRequired && !result?.evidence.length) lines.push('验收债务：本项没有线上证据，不得用入口可打开代替业务通过。');
      lines.push('');
    }
    lines.push('## 放行条件与下一步', '', '必测项全部有真实业务断言、符合模板的线上证据和清理回读，且没有失败、阻塞、未执行或不稳定；报告另需走既有归档准入与线上 verify-open。',
      '失败项按原 caseId 定向复验；根因未经诊断时为未知。本报告不自动发布，不授权超出测试身份与资源范围的操作。', '');
    return { title, format: 'md', content: lines.join('\n'), sourceId: task.id, verdict, defectCounts, evidence, verification: 'pending' };
  }
  async bindReport(id: string, reportId: unknown, publicBase = ''): Promise<AcceptanceTask> {
    const rid = text(reportId, '报告编号', false, 120);
    const prepared = await this.mutate((slice) => {
      const t = this.task(slice, id);
      if (t.status === 'cancelled') reject('task_cancelled', '任务已取消，不能关联报告', 409);
      const report = this.state.getAcceptanceReport(rid);
      if (!t.designId && t.status !== 'completed') reject('task_incomplete', '任务未完成，不能关联报告', 409);
      if (t.report) { if (t.report.id !== rid) reject('report_conflict', '已绑定不可变报告，不能替换为另一份', 409); return { bound: this.publicTask(t) }; }
      const isDesignHtmlReport = Boolean(t.designId && report?.format === 'html');
      if (t.designId && !isDesignHtmlReport && t.status !== 'completed') reject('task_incomplete', '任务未完成，不能关联报告', 409);
      if (!report || report.projectId !== t.projectId || report.sourceId !== t.id) reject('report_mismatch', '报告须属于同项目、同验收任务', 409);
      if (report.storage !== 'object' || !report.objectKey) reject('report_not_durable', '报告未进入线上持久存储，请恢复对象存储后重新归档', 409);
      if (isDesignHtmlReport) {
        const expectedCommit = t.commit?.toLowerCase();
        const actualCommit = report.commitSha?.toLowerCase();
        const bidirectionalPrefixMatch = Boolean(
          expectedCommit
          && actualCommit
          && expectedCommit.length >= 7
          && actualCommit.length >= 7
          && (expectedCommit.startsWith(actualCommit) || actualCommit.startsWith(expectedCommit)),
        );
        if (expectedCommit && actualCommit && actualCommit !== expectedCommit && !bidirectionalPrefixMatch) {
          reject('report_mismatch', '报告提交 SHA 与本轮设计验收锁定提交不一致', 409);
        }
        return { report: structuredClone(report), isDesignHtmlReport: true as const };
      }
      const source = this.reportSource(id);
      return { report: structuredClone(report), source, isDesignHtmlReport: false as const };
    });
    if (prepared.bound) return prepared.bound;
    const { report, isDesignHtmlReport } = prepared;
    if (isDesignHtmlReport) {
      const storedHtml = await this.state.readAcceptanceReportContentAsync(rid);
      if (!storedHtml || !storedHtml.trim()) reject('report_mismatch', '报告正文为空或丢失，请重新归档', 409);
    } else {
      const source = prepared.source!;
      // 远端正文和图片 I/O 不持有领取/续期队列；完成任务和任务报告仍按现有合同不可改写。
      if (report.format !== 'md' || report.title !== source.title || report.verdict !== source.verdict
        || report.defectCounts?.p0 !== source.defectCounts.p0 || report.defectCounts?.p1 !== source.defectCounts.p1
        || await this.state.readAcceptanceReportContentAsync(rid) !== (await this.state.normalizeReportInlineImages(source.content, report.inlineAssetBaseUrl ?? publicBase)).content) reject('report_mismatch', '报告正文或业务结论与冻结执行结果不一致', 409);
    }
    return this.mutate((slice) => {
      const t = this.task(slice, id);
      if (t.status === 'cancelled') reject('task_cancelled', '任务已取消，不能关联报告', 409);
      if (!isDesignHtmlReport && t.status !== 'completed') reject('task_incomplete', '任务未完成，不能关联报告', 409);
      if (t.report) { if (t.report.id !== rid) reject('report_conflict', '已绑定不可变报告，不能替换为另一份', 409); return this.publicTask(t); }
      const current = this.state.getAcceptanceReport(rid);
      if (!current || current.projectId !== report.projectId || current.sourceId !== report.sourceId
        || current.storage !== report.storage || current.objectKey !== report.objectKey
        || current.format !== report.format || current.title !== report.title || current.verdict !== report.verdict
        || current.commitSha !== report.commitSha
        || (!isDesignHtmlReport && (current.defectCounts?.p0 !== report.defectCounts?.p0
          || current.defectCounts?.p1 !== report.defectCounts?.p1
          || current.inlineAssetBaseUrl !== report.inlineAssetBaseUrl))) reject('report_mismatch', '报告状态已变化，请重新核对后绑定', 409);
      t.report = { id: rid, url: `/reports?report=${encodeURIComponent(rid)}`, verification: 'pending' };
      return this.publicTask(t);
    });
  }
}

export function startAcceptanceLeaseReaper(service: AcceptanceTaskService, options: { intervalMs?: number; log?: (message: string) => void } = {}) {
  let busy = false;
  service.setReaperActive(true, options.intervalMs ?? 30_000);
  const reapNow = async () => {
    if (busy) return;
    busy = true;
    try { await service.reconcileExpiredLeases(); }
    catch { (options.log ?? console.warn)('[acceptance] 租约收敛失败，请恢复验收持久层；任务未可靠完成'); }
    finally { busy = false; }
  };
  void reapNow();
  const timer = setInterval(() => { void reapNow(); }, options.intervalMs ?? 30_000);
  timer.unref();
  return { reapNow, stop: () => { clearInterval(timer); service.setReaperActive(false); } };
}
