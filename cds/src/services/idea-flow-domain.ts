/**
 * 想法状态机：纯函数，不碰存储和网络。服务层负责读出当前想法、调用这里、再原子写回。
 *
 * 规则来源：doc/design.cds.idea-flow.md。要点：
 * - 期只能经门禁换：申请过门（机器检查全过）-> 发起人确认 -> 另一位成员审查通过。
 * - 发起人不能审查、豁免或纠偏自己的想法（创审分离）。
 * - 预算按会话、轮次、天数计；用完或停滞后只允许收口：申请过门、缩小范围、暂停。
 */
import {
  defaultIdeaBudget, IDEA_DRAFT_CODE, IDEA_DRAFT_HTML_LIMIT, ideaAgentCommands, ideaClosingChoices, ideaDirectiveTypes,
  ideaGateLabels, ideaGateOfPhase, ideaGates, ideaNextPhase, ideaPhaseLabels,
  type Idea, type IdeaActor, type IdeaBoardLink, type IdeaBudget, type IdeaCheckItem, type IdeaCheckReport, type IdeaCommand,
  type IdeaDirective, type IdeaDraftBoard, type IdeaGate, type IdeaPerson, type IdeaPhase, type IdeaStatus, type IdeaSummary,
  type IdeaSyncState, type IdeaClosingAdvice,
} from '../shared/idea-flow.js';

export class IdeaError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string,
    public readonly extra?: Record<string, unknown>) { super(message); }
}
export function rejectIdea(status: number, code: string, message: string, extra?: Record<string, unknown>): never {
  throw new IdeaError(status, code, message, extra);
}

/** 服务层传入的操作者：沿用项目凭据解析出的身份与权限。 */
export type IdeaRequestActor = {
  kind: 'human' | 'agent'; id: string; label: string; permissions: readonly string[]; ownerUserId?: string;
};

const DAY = 86_400_000;
/** 两小时内重复开工算同一个会话，避免一次会话里多次查状态被记成多次。 */
export const IDEA_SESSION_GAP_MS = 2 * 60 * 60 * 1000;
const MAX_EVENTS = 300;
const MAX_ROUNDS = 200;

// ---------- 输入校验 ----------

function invalid(field: string, rule = '请填写有效值'): never {
  return rejectIdea(400, 'invalid', `请检查 ${field}：${rule}`);
}
function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, '需要 JSON 对象');
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max: number, optional = false): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    invalid(field, '不能为空');
  }
  if (typeof value !== 'string') invalid(field, '需要文字');
  const trimmed = value.trim();
  if (!trimmed) return optional ? undefined : invalid(field, '不能为空');
  if (trimmed.length > max) invalid(field, `不超过 ${max} 字`);
  return trimmed;
}
function required(value: unknown, field: string, max: number): string {
  return text(value, field, max) as string;
}
export function ideaRef(value: unknown, field: string): string {
  const id = required(value, field, 160);
  if (!/^[\w.:@/+\-]+$/.test(id)) invalid(field, '请使用原样编号');
  return id;
}
function oneOf<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (typeof value !== 'string' || !options.includes(value as T)) invalid(field, `只能是 ${options.join(' / ')}`);
  return value as T;
}
function count(value: unknown, field: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) invalid(field, `需要 0 到 ${max} 的整数`);
  return value;
}
function branchName(value: unknown, field: string): string | undefined {
  const name = text(value, field, 200, true);
  if (name !== undefined && (!/^[\w./-]+$/.test(name) || name.startsWith('-') || name.includes('..'))) invalid(field, '分支名称无效');
  return name;
}
function commit(value: unknown, field: string, optional = true): string | undefined {
  const sha = text(value, field, 64, optional);
  if (sha !== undefined && !/^[0-9a-f]{7,40}$/i.test(sha)) invalid(field, '需要提交编号');
  return sha?.toLowerCase();
}

function checkItems(value: unknown): IdeaCheckItem[] {
  if (!Array.isArray(value) || value.length > 80) invalid('report.items', '需要不超过 80 项的列表');
  return value.map((raw, index) => {
    const row = record(raw, `report.items[${index}]`);
    return {
      id: required(row.id, `report.items[${index}].id`, 80),
      gate: required(row.gate, `report.items[${index}].gate`, 20),
      title: required(row.title, `report.items[${index}].title`, 120),
      status: oneOf(row.status, ['pass', 'fail', 'pending', 'skip'] as const, `report.items[${index}].status`),
      // 详情可能列出很多文件路径，截断而不是拒收：报告本身是有效的。
      detail: typeof row.detail === 'string' ? (row.detail.length > 600 ? row.detail.slice(0, 597) + '...' : row.detail) : '',
    };
  });
}

/** 检查脚本的输出：报告主体，外加开工门要核对的业务页面清单（03-pages.md 的「页面」列）。 */
export type IdeaCheckOutput = Pick<IdeaCheckReport, 'commit' | 'phase' | 'gates' | 'passed' | 'total' | 'items'> & { pages?: string[] };

/** 检查脚本 --json 的输出（score.passed / score.total）或命令里的报告，统一成报告主体。 */
export function parseCheckOutput(raw: unknown): IdeaCheckOutput {
  const value = record(raw, 'report');
  const score = value.score && typeof value.score === 'object' ? value.score as Record<string, unknown> : value;
  const gates = Array.isArray(value.gates) ? value.gates.map((gate, index) => required(gate, `report.gates[${index}]`, 20)) : [];
  const items = checkItems(value.items);
  const passed = count(score.passed, 'report.passed', 200);
  const total = count(score.total, 'report.total', 200);
  if (passed > total) invalid('report.passed', '不能大于 total');
  const pages = Array.isArray(value.pages) && value.pages.length <= 40
    ? value.pages.filter((page): page is string => typeof page === 'string' && Boolean(page.trim()) && page.length <= 80).map(page => page.trim())
    : undefined;
  return { commit: commit(value.commit, 'report.commit'), phase: required(value.phase, 'report.phase', 20), gates, passed, total, items,
    ...(pages ? { pages } : {}) };
}

function boardRef(value: unknown, field: string): string | undefined {
  const id = text(value, field, 64, true);
  if (id !== undefined && !/^BRD-[A-Za-z0-9-]+$/i.test(id)) invalid(field, '需要画板编号 BRD-…');
  return id?.toUpperCase();
}
function draftCode(value: unknown, field: string): string {
  const code = required(value, field, 32);
  if (!IDEA_DRAFT_CODE.test(code)) invalid(field, '画框代号只用字母、数字、短横线和下划线，32 个字符以内');
  return code;
}
function size(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(field, `需要 ${min} 到 ${max} 的整数`);
  return value;
}
function draftHtml(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid('html', '需要草稿页面的 HTML');
  if (new TextEncoder().encode(value).length > IDEA_DRAFT_HTML_LIMIT) invalid('html', '单张草稿不超过 512 KiB，请把图片压小或拆成几张');
  return value;
}

function budgetPatch(value: unknown): Partial<IdeaBudget> {
  const row = record(value, 'budget');
  const patch: Partial<IdeaBudget> = {};
  for (const key of Object.keys(row)) {
    if (!(key in defaultIdeaBudget)) invalid(`budget.${key}`, '不认识的预算项');
    patch[key as keyof IdeaBudget] = count(row[key], `budget.${key}`, 100);
    if (patch[key as keyof IdeaBudget] === 0) invalid(`budget.${key}`, '至少为 1');
  }
  if (!Object.keys(patch).length) invalid('budget', '至少改一项');
  return patch;
}

export function parseIdeaCommand(input: unknown): IdeaCommand {
  const body = record(input, '命令');
  for (const field of ['projectId', 'actor', 'permissions', 'projectKey']) {
    if (field in body) rejectIdea(400, 'invalid', '项目和操作者由已授权的 CDS 凭据确定，请移除覆盖字段');
  }
  const type = required(body.type, 'type', 40);
  const requestId = ideaRef(body.requestId, 'requestId');
  if (type === 'idea.register') {
    return { type, requestId, name: required(body.name, 'name', 60), branch: branchName(body.branch, 'branch'),
      sponsorUserId: text(body.sponsorUserId, 'sponsorUserId', 160, true) };
  }
  const ideaId = ideaRef(body.ideaId, 'ideaId');
  const expectedVersion = body.expectedVersion === undefined ? undefined : count(body.expectedVersion, 'expectedVersion', 1_000_000);
  const base = { requestId, ideaId, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
  switch (type) {
    case 'idea.session': return { type, ...base };
    case 'idea.report': return { type, ...base, report: parseCheckOutput(body.report) };
    case 'directive.ack': return { type, ...base, directiveId: ideaRef(body.directiveId, 'directiveId'), note: required(body.note, 'note', 300) };
    case 'gate.request': return { type, ...base, gate: oneOf(body.gate, ideaGates, 'gate') };
    case 'idea.decide': return { type, ...base, choice: oneOf(body.choice, ideaClosingChoices, 'choice'), note: required(body.note, 'note', 300) };
    case 'idea.board': {
      const boardId = boardRef(body.boardId, 'boardId');
      return { type, ...base, ...(boardId ? { boardId } : {}) };
    }
    case 'idea.draft': {
      const width = size(body.width, 'width', 200, 2560);
      const height = size(body.height, 'height', 200, 2400);
      const sha = commit(body.commit, 'commit');
      return { type, ...base, code: draftCode(body.code, 'code'), title: required(body.title, 'title', 80), html: draftHtml(body.html),
        ...(width ? { width } : {}), ...(height ? { height } : {}), ...(sha ? { commit: sha } : {}) };
    }
    case 'idea.pick': return { type, ...base, code: draftCode(body.code, 'code'), note: required(body.note, 'note', 300) };
    case 'gate.confirm': return { type, ...base, gate: oneOf(body.gate, ideaGates, 'gate'), note: text(body.note, 'note', 300, true) };
    case 'gate.review': {
      const verdict = oneOf(body.verdict, ['pass', 'return'] as const, 'verdict');
      return { type, ...base, gate: oneOf(body.gate, ideaGates, 'gate'), verdict, note: required(body.note, 'note', 600),
        estimate: text(body.estimate, 'estimate', 120, true) };
    }
    case 'gate.waive': return { type, ...base, gate: oneOf(body.gate, ideaGates, 'gate'), item: ideaRef(body.item, 'item'),
      reason: required(body.reason, 'reason', 300) };
    case 'directive.issue': return { type, ...base, directiveType: oneOf(body.directiveType, ideaDirectiveTypes, 'directiveType'),
      text: required(body.text, 'text', 300), baseline: commit(body.baseline, 'baseline') };
    case 'directive.withdraw': return { type, ...base, directiveId: ideaRef(body.directiveId, 'directiveId') };
    case 'idea.budget': return { type, ...base, budget: budgetPatch(body.budget) };
    case 'idea.resume': return { type, ...base };
    case 'idea.update': {
      const patch = { name: text(body.name, 'name', 60, true), branch: branchName(body.branch, 'branch'),
        sponsorUserId: text(body.sponsorUserId, 'sponsorUserId', 160, true) };
      if (!patch.name && !patch.branch && !patch.sponsorUserId) invalid('idea.update', '至少改一项');
      return { type, ...base, ...patch };
    }
    default: return rejectIdea(400, 'invalid', `不支持的命令 ${type}`);
  }
}

// ---------- 读模型 ----------

const ratio = (round: { passed: number; total: number }) => round.total ? round.passed / round.total : 0;

/** 本期轮次：换期时清空，所以就是 rounds 本身。 */
function stalled(idea: Idea): boolean {
  if (idea.phase !== 'iterate') return false;
  const window = idea.rounds.slice(idea.stallFrom).slice(-(idea.budget.stallRounds + 1));
  if (window.length < idea.budget.stallRounds + 1) return false;
  const [first, ...rest] = window.map(ratio);
  return Math.max(...rest) <= first;
}

export function budgetUse(idea: Idea, now: Date): IdeaSummary['budget'] {
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(idea.phaseSince)) / DAY));
  if (idea.phase === 'start') {
    const limit = idea.budget.startSessions + idea.bonus.sessions;
    const dayLimit = idea.budget.startDays + idea.bonus.days;
    return { used: idea.sessions.count, limit, unit: 'session', days, dayLimit,
      exhausted: idea.sessions.count > limit || days >= dayLimit };
  }
  if (idea.phase === 'iterate') {
    const limit = idea.budget.iterateRounds + idea.bonus.rounds;
    return { used: idea.rounds.length, limit, unit: 'round', days, exhausted: idea.rounds.length >= limit };
  }
  return undefined;
}

const openGate = (idea: Idea) => idea.gates.find(gate => gate.status === 'requested');
const pendingDirectives = (idea: Idea) => idea.directives.filter(row => row.active && !row.ackedAt);

function closingRequired(idea: Idea, now: Date): boolean {
  if (idea.phase !== 'start' && idea.phase !== 'iterate') return false;
  if (openGate(idea)) return false;
  const latestClosing = idea.closings.at(-1)?.at ?? '';
  const ordered = idea.directives.some(row => row.active && row.type === '收口' && row.issuedAt > latestClosing);
  if (ordered) return true;
  // 发起人收过口之后，在出现新进度（新一轮或新会话）之前不再追问同一件事。
  const progressAt = idea.phase === 'iterate' ? idea.rounds.at(-1)?.at ?? '' : idea.sessions.lastAt ?? '';
  if (latestClosing && latestClosing >= progressAt && idea.closings.at(-1)?.phase === idea.phase) return false;
  return Boolean(budgetUse(idea, now)?.exhausted) || stalled(idea);
}

/**
 * 收口推荐：程序能算的不让人想。差得少就按现在的申请，预算见底且得分很低就先停，其余缩小范围再给余量。
 * 只是标亮一项，选择仍由发起人做。
 */
export function closingAdvice(idea: Idea, now: Date): IdeaClosingAdvice | undefined {
  if (!closingRequired(idea, now)) return undefined;
  const gaps = missing(idea).length;
  const report = idea.lastReport;
  const rate = report && report.total ? report.passed / report.total : 0;
  if (gaps <= 2) {
    return { choice: 'A', reason: gaps ? `只差 ${gaps} 项，交给审查时判断，比再改一轮快` : '机器检查都过了，直接申请过门' };
  }
  if (budgetUse(idea, now)?.exhausted && rate < 0.5) {
    return { choice: 'C', reason: `预算已用完，得分只有 ${Math.round(rate * 100)}%，先停下想清楚再继续` };
  }
  return { choice: 'B', reason: idea.phase === 'iterate'
    ? `还差 ${gaps} 项，收窄到最要紧的一件，再给 3 轮`
    : `还差 ${gaps} 项，收窄范围，再多 1 次会话和 1 天` };
}

export function ideaStatus(idea: Idea, now: Date): IdeaStatus {
  if (idea.phase === 'paused') return 'paused';
  if (idea.phase === 'live') return 'live';
  if (pendingDirectives(idea).length) return 'directive';
  if (openGate(idea)) return 'reviewing';
  if (stalled(idea)) return 'stalled';
  if (closingRequired(idea, now)) return 'closing';
  return 'normal';
}

/** 缺项取最新一次检查：服务端检查和本地检查谁新用谁。 */
function missing(idea: Idea): string[] {
  const reports = [idea.lastReport, ...idea.gates.map(gate => gate.check)].filter((row): row is IdeaCheckReport => Boolean(row));
  const latest = reports.sort((a, b) => b.at.localeCompare(a.at))[0];
  if (!latest) return [];
  const waived = new Set(idea.waivers.filter(row => row.gate === ideaGateOfPhase[idea.phase]).map(row => row.item));
  return latest.items.filter(item => item.status === 'fail' && !waived.has(item.id))
    .map(item => item.detail ? `${item.title}：${item.detail}` : item.title);
}

export function summarizeIdea(idea: Idea, now: Date): IdeaSummary {
  const score = idea.lastReport ? { passed: idea.lastReport.passed, total: idea.lastReport.total } : undefined;
  return {
    id: idea.id, projectId: idea.projectId, name: idea.name, branch: idea.branch, sponsor: idea.sponsor,
    phase: idea.phase, status: ideaStatus(idea, now),
    daysInPhase: Math.max(0, Math.floor((now.getTime() - Date.parse(idea.phaseSince)) / DAY)),
    budget: budgetUse(idea, now), score,
    trend: idea.rounds.slice(-6).map(row => Math.round(ratio(row) * 100) / 100),
    missing: missing(idea), pendingDirectives: pendingDirectives(idea), openGate: openGate(idea),
    closingRequired: closingRequired(idea, now),
    ...(() => { const advice = closingAdvice(idea, now); return advice ? { advice } : {}; })(),
    ...(idea.board ? { boardId: idea.board.id } : {}), drafts: idea.drafts?.length ?? 0,
    ...(idea.direction ? { direction: { code: idea.direction.code, title: idea.direction.title } } : {}),
    updatedAt: idea.updatedAt, version: idea.version,
  };
}

export function ideaSyncState(idea: Idea, now: Date): IdeaSyncState {
  const summary = summarizeIdea(idea, now);
  return {
    idea: idea.id, name: idea.name, phase: idea.phase, status: summary.status,
    score: summary.score ?? null,
    budget: summary.budget ? { used: summary.budget.used, limit: summary.budget.limit, unit: summary.budget.unit } : null,
    closingRequired: summary.closingRequired,
    directives: idea.directives.filter(row => row.active).map(({ id, type, text: body, issuedAt, baseline, active, ackedAt, ackNote }) =>
      ({ id, type, text: body, issuedAt, active, ...(baseline ? { baseline } : {}), ...(ackedAt ? { ackedAt } : {}), ...(ackNote ? { ackNote } : {}) })),
    missing: summary.missing,
    board: idea.board?.id ?? null,
    syncedAt: now.toISOString(),
  };
}

// ---------- 状态机 ----------

export type IdeaCommandContext = {
  now: Date;
  /** 申请立项门 / 开工门时由服务层先跑好的服务端检查。 */
  serverCheck?: IdeaCheckOutput;
  /** 按用户编号查显示名；查不到就用编号本身。 */
  personLabel?: (id: string) => string | undefined;
  /** 会写画板的命令由服务层先写好设计画板，这里只记结果。 */
  board?: IdeaBoardEffect;
};
export type IdeaBoardEffect = { link?: IdeaBoardLink; frame?: { frameId: string; code: string; title: string } };

/** 预检时代替真实画板结果：先确认命令本身能执行，再去写画板，避免写了画板却记不进想法。 */
export const IDEA_BOARD_PRECHECK: IdeaBoardEffect = {
  link: { id: 'BRD-PRECHECK', linkedAt: '', via: 'created' }, frame: { frameId: 'precheck', code: 'precheck', title: 'precheck' },
};

function identity(actor: IdeaRequestActor): IdeaActor {
  return { kind: actor.kind, id: actor.id, label: actor.label };
}
function person(id: string, context: IdeaCommandContext): IdeaPerson {
  return { id, label: context.personLabel?.(id) ?? id };
}

function freshPhase(idea: Idea, phase: IdeaPhase, at: string): void {
  idea.phase = phase;
  idea.phaseSince = at;
  idea.sessions = { count: 0 };
  idea.bonus = { sessions: 0, days: 0, rounds: 0 };
  idea.stallFrom = 0;
  idea.rounds = [];
}

function log(idea: Idea, actor: IdeaActor, at: string, kind: string, body: string): void {
  idea.events.push({ at, actor, kind, text: body });
  if (idea.events.length > MAX_EVENTS) idea.events.splice(0, idea.events.length - MAX_EVENTS);
}

const SYSTEM: IdeaActor = { kind: 'system', id: 'cds', label: 'CDS' };

export function newIdeaId(existing: Iterable<string>): string {
  let max = 0;
  for (const id of existing) {
    const match = /^IDEA-(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `IDEA-${String(max + 1).padStart(3, '0')}`;
}

/** 治理动作：只有已登录、有确认权限、且不是发起人本人的成员能做。 */
function requireGovernor(idea: Idea, actor: IdeaRequestActor, what: string): void {
  if (actor.kind !== 'human' || !actor.permissions.includes('approve')) {
    rejectIdea(403, 'governance_forbidden', `${what}只能由流程负责人在 CDS 页面上操作`);
  }
  if (idea.sponsor?.id === actor.id) rejectIdea(403, 'self_review', `发起人不能${what}自己的想法，请由流程负责人或研发处理`);
}

/** 选方向、收口、申请过门是发起人的决定：Agent 代发起人执行，人在页面上操作时必须是发起人本人。 */
function requireSponsorIfHuman(idea: Idea, actor: IdeaRequestActor, what: string): void {
  if (actor.kind === 'human' && idea.sponsor && idea.sponsor.id !== actor.id) {
    rejectIdea(403, 'not_sponsor', `${what}由发起人 ${idea.sponsor.label} 本人决定；流程负责人可以用纠偏「收口」或「提醒」`);
  }
}

function requireCurrentGate(idea: Idea, gate: IdeaGate): void {
  if (idea.phase === 'paused') rejectIdea(409, 'paused', '想法已暂停，请先由流程负责人恢复');
  const current = ideaGateOfPhase[idea.phase];
  if (current !== gate) {
    rejectIdea(409, 'wrong_gate', `现在处在${ideaPhaseLabels[idea.phase]}，${current ? `下一道门是${ideaGateLabels[current]}` : '没有待过的门'}`);
  }
}

/**
 * 在一份想法副本上执行命令，返回改过的副本（注册时是新想法）。
 * 不满足条件一律抛 IdeaError，调用方不写入任何东西。
 */
export function applyIdeaCommand(ideas: ReadonlyMap<string, Idea>, projectId: string, actor: IdeaRequestActor,
  command: IdeaCommand, context: IdeaCommandContext): Idea {
  const at = context.now.toISOString();
  const who = identity(actor);
  const agentAllowed = ideaAgentCommands.includes(command.type);
  if (!actor.permissions.includes(agentAllowed ? 'propose' : 'approve')) {
    rejectIdea(403, 'write_forbidden', agentAllowed ? '当前授权不允许修改想法，请检查项目凭据权限' : '这项操作只能由项目成员在 CDS 页面上处理');
  }

  if (command.type === 'idea.register') {
    if ([...ideas.values()].some(row => row.name === command.name && row.phase !== 'live')) {
      rejectIdea(409, 'duplicate_name', `已有同名想法「${command.name}」，请直接使用它或换个名字`);
    }
    const sponsorId = command.sponsorUserId ?? (actor.kind === 'human' ? actor.id : actor.ownerUserId);
    const idea: Idea = {
      id: newIdeaId(ideas.keys()), projectId, name: command.name, ...(command.branch ? { branch: command.branch } : {}),
      ...(sponsorId ? { sponsor: actor.kind === 'human' && sponsorId === actor.id ? { id: actor.id, label: actor.label } : person(sponsorId, context) } : {}),
      createdAt: at, createdBy: who, updatedAt: at, version: 1,
      phase: 'start', phaseSince: at, budget: { ...defaultIdeaBudget }, sessions: { count: 0 },
      bonus: { sessions: 0, days: 0, rounds: 0 }, stallFrom: 0, rounds: [],
      directives: [], waivers: [], gates: [], closings: [], events: [],
    };
    log(idea, who, at, 'registered', `登记想法「${idea.name}」，进入开始期`);
    if (context.board?.link) {
      idea.board = context.board.link;
      idea.drafts = [];
      log(idea, SYSTEM, at, 'board', `建好设计草稿画板 ${idea.board.id}，方向稿和原型页面都推到这里`);
    }
    return idea;
  }

  const current = ideas.get(command.ideaId);
  if (!current) return rejectIdea(404, 'not_found', `没有想法 ${command.ideaId}`);
  if (command.expectedVersion !== undefined && command.expectedVersion !== current.version) {
    rejectIdea(409, 'version_conflict', '想法已经变化，请刷新后重试', { version: current.version });
  }
  const idea: Idea = structuredClone(current);
  idea.updatedAt = at;
  idea.version += 1;

  switch (command.type) {
    case 'idea.session': {
      const last = idea.sessions.lastAt ? Date.parse(idea.sessions.lastAt) : 0;
      if (!last || context.now.getTime() - last > IDEA_SESSION_GAP_MS) {
        idea.sessions.count += 1;
        log(idea, who, at, 'session', `开始第 ${idea.sessions.count} 个会话（${ideaPhaseLabels[idea.phase]}）`);
      }
      idea.sessions.lastAt = at;
      return idea;
    }
    case 'idea.report': {
      idea.lastReport = { ...command.report, source: 'local', at, by: who };
      const sha = command.report.commit;
      if (idea.phase === 'iterate' && sha && !idea.rounds.some(row => row.commit === sha)) {
        idea.rounds.push({ commit: sha, at, passed: command.report.passed, total: command.report.total });
        if (idea.rounds.length > MAX_ROUNDS) idea.rounds.splice(0, idea.rounds.length - MAX_ROUNDS);
        log(idea, who, at, 'round', `第 ${idea.rounds.length} 轮：得分 ${command.report.passed}/${command.report.total}`);
        // 停滞后自动冻结范围：基线就是这一轮的提交，本地检查会拦下之后对一页纸和要办成的事的改动。
        if (stalled(idea) && !idea.directives.some(row => row.active && row.type === '冻结范围')) {
          idea.directives.push({
            id: `D${idea.directives.length + 1}`, type: '冻结范围', baseline: sha, issuedAt: at, issuedBy: SYSTEM, active: true,
            text: `连续 ${idea.budget.stallRounds} 轮得分没有提高，范围已自动冻结：只允许能提高得分的修改，新想法写进 05-later.md`,
          });
          log(idea, SYSTEM, at, 'directive', '停滞，自动冻结范围');
        }
      }
      return idea;
    }
    case 'directive.ack': {
      const directive = idea.directives.find(row => row.id === command.directiveId);
      if (!directive || !directive.active) return rejectIdea(404, 'not_found', `没有生效的指令 ${command.directiveId}`);
      if (directive.ackedAt) rejectIdea(409, 'already_acked', '这条指令已经回报过');
      Object.assign(directive, { ackedAt: at, ackNote: command.note, ackedBy: who });
      log(idea, who, at, 'ack', `回报指令 ${directive.id}（${directive.type}）：${command.note}`);
      return idea;
    }
    case 'gate.request': {
      requireSponsorIfHuman(idea, actor, '申请过门');
      requireCurrentGate(idea, command.gate);
      if (openGate(idea)) rejectIdea(409, 'gate_open', `${ideaGateLabels[command.gate]}已在审查中`);
      if (pendingDirectives(idea).length) rejectIdea(409, 'directive_pending', '有未回报的纠偏指令，先执行并回报');
      let check: IdeaCheckReport | undefined;
      if (command.gate !== 'launch') {
        if (!context.serverCheck) return rejectIdea(503, 'check_unavailable', 'CDS 暂时无法检查这个想法的仓库，请稍后重试');
        const { pages: _pages, ...body } = context.serverCheck;
        check = { ...body, source: 'server', at, by: SYSTEM };
        const waived = new Set(idea.waivers.filter(row => row.gate === command.gate).map(row => row.item));
        const failing = check.items.filter(item => item.status === 'fail' && !waived.has(item.id));
        if (failing.length) {
          return rejectIdea(409, 'gate_check_failed', `机器检查还有 ${failing.length} 项没过，过门前先补齐`, {
            items: failing.map(({ id, title, detail }) => ({ id, title, detail })), commit: check.commit,
          });
        }
      }
      idea.gates.push({ gate: command.gate, status: 'requested', requestedAt: at, requestedBy: who, ...(check ? { check } : {}) });
      log(idea, who, at, 'gate_requested', `申请${ideaGateLabels[command.gate]}${check ? `，服务端检查 ${check.passed}/${check.total}` : ''}`);
      return idea;
    }
    case 'idea.decide': {
      requireSponsorIfHuman(idea, actor, '收口');
      if (idea.phase !== 'start' && idea.phase !== 'iterate') rejectIdea(409, 'wrong_phase', '只有开始期和迭代期需要收口');
      idea.closings.push({ choice: command.choice, note: command.note, at, by: who, phase: idea.phase });
      if (command.choice === 'B') {
        if (idea.phase === 'start') { idea.bonus.sessions += 1; idea.bonus.days += 1; }
        else { idea.stallFrom = idea.rounds.length; idea.bonus.rounds += 3; }
      }
      if (command.choice === 'C') { idea.pausedFrom = idea.phase; idea.phase = 'paused'; }
      log(idea, who, at, 'closing', `收口选 ${command.choice}：${command.note}`);
      return idea;
    }
    case 'idea.board': {
      if (idea.phase === 'live' || idea.phase === 'paused') rejectIdea(409, 'wrong_phase', `${ideaPhaseLabels[idea.phase]}的想法不能换画板`);
      if (openGate(idea)) rejectIdea(409, 'gate_open', '过门审查中，画板不能更换');
      if (command.boardId && idea.board?.id === command.boardId) rejectIdea(409, 'already_linked', `已经在用画板 ${command.boardId}`);
      const link = context.board?.link;
      if (!link) return rejectIdea(503, 'board_unavailable', 'CDS 暂时无法建立设计画板，请稍后用原请求编号重试');
      const previous = idea.board?.id;
      idea.board = link;
      // 草稿记录和选定方向都指向旧画板的画框，换画板后作废，按新画板重新推。
      idea.drafts = [];
      delete idea.direction;
      log(idea, who, at, 'board', link.via === 'adopted'
        ? `改用已有画板 ${link.id}${previous ? `（原画板 ${previous}）` : ''}，已设为团队可见`
        : `新建设计草稿画板 ${link.id}${previous ? `（原画板 ${previous}）` : ''}`);
      return idea;
    }
    case 'idea.draft': {
      if (idea.phase === 'live' || idea.phase === 'paused') rejectIdea(409, 'wrong_phase', `${ideaPhaseLabels[idea.phase]}的想法不再推草稿`);
      if (openGate(idea)) rejectIdea(409, 'gate_open', '过门审查中，草稿已冻结；审查结束后再推');
      if (!idea.board) rejectIdea(409, 'no_board', '这个想法还没有设计草稿画板，先运行 cdscli idea link-board 建一张');
      const frame = context.board?.frame;
      if (!frame) return rejectIdea(503, 'board_unavailable', 'CDS 暂时无法写入设计画板，请稍后用原请求编号重试');
      const drafts = (idea.drafts ?? []).filter(row => row.code.toLowerCase() !== frame.code.toLowerCase());
      drafts.push({ code: frame.code, title: frame.title, frameId: frame.frameId, at, by: who, phase: idea.phase,
        ...(command.commit ? { commit: command.commit } : {}) });
      idea.drafts = drafts;
      log(idea, who, at, 'draft', `推送草稿 ${frame.code}「${frame.title}」到画板 ${idea.board!.id}`);
      return idea;
    }
    case 'idea.pick': {
      requireSponsorIfHuman(idea, actor, '选方向');
      if (idea.phase !== 'start') rejectIdea(409, 'wrong_phase', '选方向是开始期的事；迭代期改方向请找流程负责人退回开始期');
      if (openGate(idea)) rejectIdea(409, 'gate_open', '立项门审查中，方向已冻结');
      if (!idea.board) rejectIdea(409, 'no_board', '这个想法还没有设计草稿画板，先运行 cdscli idea link-board 建一张');
      const frame = context.board?.frame;
      if (!frame) return rejectIdea(503, 'board_unavailable', 'CDS 暂时无法写入设计画板，请稍后用原请求编号重试');
      idea.direction = { code: frame.code, title: frame.title, frameId: frame.frameId, note: command.note, at, by: who };
      log(idea, who, at, 'direction', `选定方向 ${frame.code}「${frame.title}」：${command.note}`);
      return idea;
    }
    case 'gate.confirm': {
      if (actor.kind !== 'human') rejectIdea(403, 'governance_forbidden', '确认必须由发起人本人登录 CDS 后操作');
      const gate = openGate(idea);
      if (!gate || gate.gate !== command.gate) return rejectIdea(409, 'gate_not_open', `${ideaGateLabels[command.gate]}还没有申请`);
      if (idea.sponsor && idea.sponsor.id !== actor.id) rejectIdea(403, 'not_sponsor', `请由发起人 ${idea.sponsor.label} 本人确认`);
      // 登记时只知道发起人编号；本人确认时顺带补上显示名。
      idea.sponsor = { id: actor.id, label: actor.label };
      gate.confirmation = { by: who, at, ...(command.note ? { note: command.note } : {}) };
      log(idea, who, at, 'confirmed', `发起人确认${ideaGateLabels[command.gate]}`);
      return idea;
    }
    case 'gate.review': {
      requireGovernor(idea, actor, '审查');
      const gate = openGate(idea);
      if (!gate || gate.gate !== command.gate) return rejectIdea(409, 'gate_not_open', `${ideaGateLabels[command.gate]}还没有申请`);
      if (command.verdict === 'pass' && !gate.confirmation) rejectIdea(409, 'unconfirmed', '发起人还没有确认，不能通过');
      gate.review = { by: who, at, verdict: command.verdict, note: command.note, ...(command.estimate ? { estimate: command.estimate } : {}) };
      gate.status = command.verdict === 'pass' ? 'passed' : 'returned';
      if (command.verdict === 'pass') {
        freshPhase(idea, ideaNextPhase[command.gate], at);
        log(idea, who, at, 'gate_passed', `${ideaGateLabels[command.gate]}通过，进入${ideaPhaseLabels[idea.phase]}：${command.note}`);
      } else {
        log(idea, who, at, 'gate_returned', `${ideaGateLabels[command.gate]}退回：${command.note}`);
      }
      return idea;
    }
    case 'gate.waive': {
      requireGovernor(idea, actor, '豁免');
      if (command.gate === 'launch') rejectIdea(409, 'no_waiver', '上线门不设豁免，底线项不得放行');
      if (idea.waivers.some(row => row.gate === command.gate && row.item === command.item)) rejectIdea(409, 'already_waived', '这一项已经豁免过');
      idea.waivers.push({ gate: command.gate, item: command.item, reason: command.reason, by: who, at });
      log(idea, who, at, 'waived', `豁免${ideaGateLabels[command.gate]}检查项 ${command.item}：${command.reason}`);
      return idea;
    }
    case 'directive.issue': {
      requireGovernor(idea, actor, '纠偏');
      const directive: IdeaDirective = { id: `D${idea.directives.length + 1}`, type: command.directiveType, text: command.text,
        issuedAt: at, issuedBy: who, active: true };
      if (command.directiveType === '冻结范围') {
        const baseline = command.baseline ?? idea.lastReport?.commit ?? idea.rounds.at(-1)?.commit;
        if (!baseline) return rejectIdea(400, 'invalid', '冻结范围需要基线提交：想法还没有上报过检查，请填写提交编号');
        directive.baseline = baseline;
      }
      if (command.directiveType === '退回') {
        const back: Partial<Record<IdeaPhase, IdeaPhase>> = { iterate: 'start', launch: 'iterate' };
        const target = back[idea.phase];
        if (!target) return rejectIdea(409, 'wrong_phase', `${ideaPhaseLabels[idea.phase]}没有可退回的上一期`);
        for (const gate of idea.gates) if (gate.status === 'requested') gate.status = 'returned';
        freshPhase(idea, target, at);
      }
      if (command.directiveType === '暂停') {
        if (idea.phase === 'paused' || idea.phase === 'live') rejectIdea(409, 'wrong_phase', '这个想法现在不能暂停');
        idea.pausedFrom = idea.phase;
        idea.phase = 'paused';
      }
      idea.directives.push(directive);
      log(idea, who, at, 'directive', `下达指令 ${directive.id}（${directive.type}）：${directive.text}`);
      return idea;
    }
    case 'directive.withdraw': {
      requireGovernor(idea, actor, '撤销指令');
      const directive = idea.directives.find(row => row.id === command.directiveId && row.active);
      if (!directive) return rejectIdea(404, 'not_found', `没有生效的指令 ${command.directiveId}`);
      directive.active = false;
      directive.withdrawnAt = at;
      log(idea, who, at, 'directive_withdrawn', `撤销指令 ${directive.id}（${directive.type}）`);
      return idea;
    }
    case 'idea.budget': {
      requireGovernor(idea, actor, '调整预算');
      idea.budget = { ...idea.budget, ...command.budget };
      log(idea, who, at, 'budget', `调整预算：${Object.entries(command.budget).map(([key, value]) => `${key}=${value}`).join('，')}`);
      return idea;
    }
    case 'idea.resume': {
      requireGovernor(idea, actor, '恢复');
      if (idea.phase !== 'paused') rejectIdea(409, 'not_paused', '想法没有暂停');
      const target = idea.pausedFrom ?? 'start';
      freshPhase(idea, target, at);
      delete idea.pausedFrom;
      for (const row of idea.directives) if (row.active && row.type === '暂停') { row.active = false; row.withdrawnAt = at; }
      log(idea, who, at, 'resumed', `恢复到${ideaPhaseLabels[target]}，预算重新计算`);
      return idea;
    }
    case 'idea.update': {
      requireGovernor(idea, actor, '修改');
      if (command.name) idea.name = command.name;
      if (command.branch) idea.branch = command.branch;
      if (command.sponsorUserId) idea.sponsor = person(command.sponsorUserId, context);
      log(idea, who, at, 'updated', '修改想法信息');
      return idea;
    }
  }
  return rejectIdea(400, 'invalid', '不支持的命令');
}

// ---------- 设计草稿核对 ----------

const sameTitle = (a: string, b: string) => a.replace(/\s+/g, '') === b.replace(/\s+/g, '');

/**
 * 把画板事实并进服务端检查：立项门核对 start.board，开工门核对 iterate.drafts。
 * 本地脚本对这两项只报「待 CDS」，这里换成通过或未过；旧脚本没报这一项就补上。两项都能由流程负责人豁免。
 * board 是想法画板的当前摘要，null 表示读不到（已删除）；没有画板服务的实例不调用这里，两项保持「待 CDS」。
 */
export function mergeDraftChecks(check: IdeaCheckOutput, gate: IdeaGate, idea: Idea, board: IdeaDraftBoard | null): IdeaCheckOutput {
  const { pages, ...rest } = check;
  let row: IdeaCheckItem | undefined;
  if (gate === 'start') {
    const problems: string[] = [];
    if (!idea.board) problems.push('想法还没有设计草稿画板，运行 cdscli idea link-board 建一张');
    else if (!board) problems.push(`画板 ${idea.board.id} 已不存在或读不到，运行 cdscli idea link-board 重新建一张`);
    else {
      if (board.frames.length < 2) problems.push(`画板 ${board.id} 上只有 ${board.frames.length} 张方向稿，至少要 2 个不同方向（cdscli idea draft）`);
      if (!board.winnerFrameId || !board.frames.some(frame => frame.id === board.winnerFrameId)) {
        problems.push('还没有选定方向：老板选好后运行 cdscli idea pick <画框代号> --note 为什么');
      }
    }
    row = { id: 'start.board', gate: 'start', title: '画板上有方向稿并已选定', status: problems.length ? 'fail' : 'pass', detail: problems.join('；') };
  } else if (gate === 'iterate') {
    const problems: string[] = [];
    if (!idea.board) problems.push('想法还没有设计草稿画板，运行 cdscli idea link-board 建一张');
    else if (!board) problems.push(`画板 ${idea.board.id} 已不存在或读不到`);
    else {
      const onBoard = new Set(board.frames.map(frame => frame.id));
      const fresh = (idea.drafts ?? []).filter(row => row.phase === 'iterate' && row.at >= idea.phaseSince && onBoard.has(row.frameId));
      if (pages?.length) {
        const absent = pages.filter(page => !fresh.some(row => sameTitle(row.title, page)));
        if (absent.length) problems.push(`这些页面本期还没推到画板 ${board.id}：${absent.join('、')}（构建原型后运行 cdscli idea draft --pages）`);
      } else if (!fresh.length) {
        problems.push(`本期还没有原型页面推到画板 ${board.id}（构建原型后运行 cdscli idea draft --pages）`);
      }
    }
    row = { id: 'iterate.drafts', gate: 'iterate', title: '原型页面都已推到画板', status: problems.length ? 'fail' : 'pass', detail: problems.join('；') };
  }
  if (!row) return rest;
  const items = rest.items.some(item => item.id === row!.id)
    ? rest.items.map(item => item.id === row!.id ? row! : item)
    : [...rest.items, row];
  const passed = items.filter(item => item.status === 'pass').length;
  const total = items.filter(item => item.status === 'pass' || item.status === 'fail').length;
  return { ...rest, items, passed, total };
}
