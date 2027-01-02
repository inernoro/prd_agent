import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectApiClient } from './bridge.mjs';

const text = max => z.string().trim().min(1).max(max);
const id = text(160).regex(/^[\w.:@/+\-]+$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const source = z.object({
  type: z.enum(['manual', 'review', 'test', 'incident', 'code', 'adr', 'import']),
  ref: text(300),
  url: text(2000).optional(),
}).strict();
const titleAndSummary = { title: text(120), summary: text(4000).optional() };
const debt = {
  ...titleAndSummary,
  module: text(80).optional(),
  whyDebt: text(4000).optional(),
  decisionId: id.optional(),
  priority: z.enum(['high', 'mid', 'low']).optional(),
  criteria: z.array(text(400)).max(32).optional(),
  impact: text(4000).optional(),
  owner: text(120).optional(),
  dueAt: day.optional(),
  trigger: text(4000).optional(),
  tags: z.array(text(80)).max(20).optional(),
  rootCause: z.object({ state: z.enum(['pending', 'suspected', 'confirmed']), text: text(4000).optional(), basis: text(4000).optional() }).strict().optional(),
};
const submit = { requestId: id, source };
const proposalSubmit = {
  ...submit, source: source.extend({ excerpt: text(1200).optional() }),
  skill: text(80).optional(), confidence: z.number().min(0).max(1).optional(),
};
const decisionLink = z.object({ type: z.enum(['doc', 'adr', 'issue']), title: text(200), url: text(2000) }).strict();
const pullRequest = z.object({
  url: text(2000), target: z.object({ label: text(160), path: text(2000) }).strict().optional(),
}).strict();
const decisionChange = z.object({
  decisionId: id, expectedVersion: z.number().int().min(1), change: z.enum(['amended', 'accepted']),
}).strict();
const decisionOption = z.object({ title: text(120), benefits: text(2000).optional(), drawbacks: text(2000).optional() }).strict();
const subjectKind = z.enum(['feature', 'config', 'preview', 'module']);
const provenance = z.object({ level: z.enum(['original', 'backfilled', 'inferred']), url: text(2000),
  occurredOn: day.optional(), decidedBy: text(120).optional(), basis: text(4000).optional() }).strict()
  .refine(value => value.level !== 'inferred' || Boolean(value.basis));
const distinction = z.object({ debtIds: z.array(id).min(1).max(6), reason: text(2000) }).strict();
const target = { proposalId: text(160).regex(/^[A-Za-z0-9_-]+$/), expectedVersion: z.number().int().positive() };
const confirmation = z.object({
  ...target, projectId: id, requestId: z.uuid(), expiresAt: z.iso.datetime(),
  status: z.enum(['pending', 'confirmed', 'handled', 'rejected', 'withdrawn', 'expired', 'changed']),
  decisionId: id.optional(),
});
const milestoneOwner = z.object({ name: text(120), initials: text(8).optional(), role: text(80).optional() }).strict();
const schemas = {
  cds_planning_read: z.discriminatedUnion('view', [
    z.object({ view: z.literal('board') }).strict(),
    z.object({ view: z.literal('milestones') }).strict(),
    z.object({ view: z.literal('decisions'), q: text(200).optional(), subjectKind: subjectKind.optional(), subjectRef: text(200).optional() })
      .strict().refine(value => (value.subjectKind === undefined) === (value.subjectRef === undefined)),
    z.object({ view: z.literal('changes'), branchId: id.optional() }).strict(),
    z.object({ view: z.literal('debts'), q: text(200).optional(), cursor: text(300).optional(), branch: id.optional(), module: text(80).optional(),
      status: z.enum(['unpaid', 'review_due', 'overdue', 'open', 'deferred', 'in_progress', 'repaid', 'dropped', 'all']).optional() }).strict(),
    z.object({ view: z.literal('debt'), debtId: id }).strict(),
    z.object({ view: z.literal('duplicates'), title: text(120) }).strict(),
    z.object({ view: z.literal('stats'), from: day.optional(), to: day.optional(), branch: id.optional() }).strict(),
  ]),
  cds_planning_propose: z.discriminatedUnion('kind', [
    z.object({ ...proposalSubmit, kind: z.literal('debt'), draft: z.object(debt).strict() }).strict(),
    z.object({ ...proposalSubmit, kind: z.literal('decision'), decisionChange: decisionChange.optional(), draft: z.object({
      ...titleAndSummary, rationale: text(6000).optional(), owner: text(120).optional(), reviewAt: day.optional(),
      decisionKind: z.enum(['forward', 'debt']).optional(), options: z.array(decisionOption).max(12).optional(),
      chosenOption: text(120).optional(), consequences: text(4000).optional(),
      resolves: z.array(id).max(32).optional(), links: z.array(decisionLink).max(16).optional(), pullRequest: pullRequest.optional(),
      aliases: z.array(text(96)).max(16).optional(), appliesTo: z.array(z.object({ kind: subjectKind, ref: text(200) }).strict()).max(16).optional(),
      provenance: provenance.optional(),
    }).strict() }).strict(),
    z.object({ ...proposalSubmit, kind: z.literal('plan'), draft: z.object({
      ...titleAndSummary, decisionId: id.optional(), owner: text(120).optional(), startAt: day.optional(), dueAt: day.optional(),
      debtIds: z.array(id).min(1).max(100).refine(ids => new Set(ids).size === ids.length).optional(),
    }).strict() }).strict(),
  ]),
  cds_planning_capture_decision: z.object({
    ...submit,
    ...titleAndSummary,
    rationale: text(6000),
    category: z.enum(['product', 'tech', 'visual']).optional(),
    track: z.enum(['main', 'branch']).optional(),
    branch: text(160).optional(),
    branchTitle: text(120).optional(),
    milestoneId: id.optional(),
    owner: text(120).optional(),
    agent: text(120).optional(),
    humanQuote: text(2000).optional(),
    tradeoff: text(2000).optional(),
    rejectedOption: text(2000).optional(),
    revisitWhen: text(1000).optional(),
    engScope: text(400).optional(),
    captureOrigin: z.enum(['live', 'curated']).optional(),
    aliases: z.array(text(96)).max(16).optional(),
    appliesTo: z.array(z.object({ kind: subjectKind, ref: text(200) }).strict()).max(16).optional(),
    links: z.array(decisionLink).max(16).optional(),
    pullRequest: pullRequest.optional(),
    provenance: provenance.optional(),
  }).strict(),
  cds_planning_milestone: z.discriminatedUnion('action', [
    z.object({
      action: z.literal('create'),
      ...submit,
      title: text(120),
      goalSummary: text(1000),
      targetDate: day.optional(),
      status: z.enum(['planned', 'active', 'reached']).optional(),
      branchIds: z.array(text(160)).max(32).optional(),
      owners: z.array(milestoneOwner).max(12).optional(),
    }).strict(),
    z.object({
      action: z.literal('update'),
      requestId: id,
      milestoneId: id,
      expectedVersion: z.number().int().positive(),
      title: text(120).optional(),
      goalSummary: text(1000).optional(),
      targetDate: day.nullable().optional(),
      branchIds: z.array(text(160)).max(32).optional(),
      owners: z.array(milestoneOwner).max(12).optional(),
    }).strict(),
    z.object({
      action: z.literal('reach'),
      requestId: id,
      milestoneId: id,
      expectedVersion: z.number().int().positive(),
      note: text(1000).optional(),
      reachedAt: day.optional(),
    }).strict(),
  ]),
  cds_planning_record_debt: z.object({ ...submit, ...debt, distinction: distinction.optional() }).strict(),
  cds_planning_request_confirmation: z.object(target).strict(),
  cds_planning_wait_confirmation: z.object({ ...target, requestId: z.uuid(), seconds: z.number().int().min(1).max(25).optional() }).strict(),
};

const permissions = {
  cds_planning_read: 'read',
  cds_planning_propose: 'propose',
  cds_planning_capture_decision: 'propose',
  cds_planning_milestone: 'propose',
  cds_planning_record_debt: 'write',
  cds_planning_request_confirmation: 'propose',
  cds_planning_wait_confirmation: 'propose',
};
const descriptions = {
  cds_planning_request_confirmation: '用户明确要确认某条决策时发起一次。保留原请求编号 requestId、提案和版本。立即用本轮最终回复发送 confirmationUrl、标题、原因和到期时间，提示成员本人确认后回复「可以了」。结束本轮，不等待或轮询。新链接会替换旧链接。',
  cds_planning_wait_confirmation: '仅在用户针对确认链接回复「可以了」后，用原提案、版本和 requestId 查询，seconds 设为 2。pending 时告知仍待确认，停止查询，不自动续查或重发。仅在 confirmed 且有 decisionId 时报告成员已确认。',
  cds_planning_read: '读当前 CDS 项目的推进、里程碑、债务、证据与历史或演进。milestones 读取阶段里程碑，decisions 按日常说法及适用对象检索，changes 读配置变更事实，duplicates 按标题查找疑似重复。项目随已授权凭据确定。',
  cds_planning_propose: '提交债务、决策或计划草稿。仅在用户要求记录或已决定长期做法时提交决策。先查已有决定和提案，用 title 写一句结论、rationale 写一句原因，避免按 PR 或文档批量补录。计划可附本项目的未偿债务编号。由成员确认。',
  cds_planning_capture_decision: '在开发对话中敲定影响产品方向、协作规范或重要取舍时静默沉淀关键决策。必须使用日常中文，禁止贴代码片段、文件路径、提交哈希或驼峰标识符（后端会以 422 拦截非人话文本）。标明决策人与协作智能体，不打断当前对话。',
  cds_planning_milestone: '创建、更新分支挂接或标记达成阶段里程碑。将开发分支挂接到里程碑后，分支上的关键决策会自动归集到里程碑档案中。',
  cds_planning_record_debt: '用户明确要求登记这笔债务时使用。用户确认另记且给出区别时，提交已核对的候选编号和说明。返回正式债务编号。重试沿用原 requestId 与内容。',
};
export const PLANNING_TOOLS = Object.entries(schemas).map(([name, schema]) => ({
  name, description: descriptions[name], inputSchema: { ...z.toJSONSchema(schema, { unrepresentable: 'any' }), type: 'object' },
  annotations: { readOnlyHint: permissions[name] === 'read' || name === 'cds_planning_wait_confirmation',
    destructiveHint: false, idempotentHint: name !== 'cds_planning_request_confirmation', openWorldHint: false },
}));

export function createPlanningBridge(credentials, options = {}) {
  const client = createProjectApiClient(credentials, options);
  const path = `/api/projects/${encodeURIComponent(credentials.projectId)}/planning`;
  const request = (method, endpoint, body) => client.request(method, path + endpoint, body);
  function scope(resource) {
    if (!resource || resource.projectId !== credentials.projectId) throw new Error('CDS 规划结果与当前项目不符');
    return resource;
  }
  async function listTools() {
    const result = scope(await request('GET', '/capabilities'));
    const allowed = result.permissions;
    if (result.protocolVersion !== 1 || !Array.isArray(allowed) || new Set(allowed).size !== allowed.length
      || allowed.some(permission => !['read', 'propose', 'write', 'approve'].includes(permission))) {
      throw new Error('CDS 工程规划协议与当前 MCP 不兼容，请更新服务或桥接');
    }
    return PLANNING_TOOLS.filter(tool => allowed.includes(permissions[tool.name])
      && (!tool.name.endsWith('_confirmation') || result.decisionConfirmation === true));
  }
  async function followConfirmation(input) {
    const route = '/decision-confirmations';
    const until = Date.now() + (input.seconds ?? 20) * 1000;
    while (true) {
      const raw = scope(input.requestId
        ? await request('GET', route + '/' + input.proposalId + '?requestId=' + input.requestId)
        : await request('POST', route, input));
      const checked = confirmation.safeParse(raw);
      if (!checked.success || checked.data.proposalId !== input.proposalId || checked.data.expectedVersion !== input.expectedVersion
          || (input.requestId && checked.data.requestId !== input.requestId)
          || (checked.data.status === 'confirmed') !== Boolean(checked.data.decisionId)) {
        throw new Error('确认回执不完整或目标不一致，请核对原请求');
      }
      const receipt = checked.data;
      if (!input.requestId) {
        if (receipt.status !== 'pending' || typeof raw.title !== 'string' || !raw.title.trim()
            || typeof raw.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.ticket)) throw new Error('未取得有效确认链接');
        const url = new URL('/confirm-decision', credentials.host);
        url.hash = new URLSearchParams({ project: credentials.projectId, proposal: input.proposalId, ticket: raw.ticket }).toString();
        return { ...receipt, title: raw.title, rationale: typeof raw.rationale === 'string' ? raw.rationale : undefined, confirmationUrl: url.href };
      }
      const left = until - Date.now();
      if (receipt.status !== 'pending' || left <= 0) return receipt;
      await delay(Math.min(3000, left));
    }
  }
  async function read(input) {
    if (input.view === 'board') {
      const value = scope(await request('GET', ''));
      for (const field of ['decisions', 'milestones', 'plans', 'proposals', 'events', 'pullRequests']) value[field]?.forEach(scope);
      value.decisions?.forEach(decision => decision.pullRequests?.forEach(scope));
      return value;
    }
    if (input.view === 'debt') {
      const value = scope(await request('GET', '/debts/' + encodeURIComponent(input.debtId)));
      scope(value.debt);
      if (value.debt.id !== input.debtId) throw new Error('CDS 返回的债务与请求编号不符');
      value.events?.forEach(scope);
      return value;
    }
    const { view, status, ...filters } = input;
    if (status) filters.view = status;
    const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== undefined)).toString();
    const value = scope(await request('GET', '/' + view + (query ? '?' + query : '')));
    if (view === 'debts' || view === 'decisions' || view === 'milestones') value.items.forEach(scope);
    if (view === 'changes') value.facts.forEach(scope);
    return value;
  }
  return {
    listTools,
    close: () => client.close(),
    async call(name, input = {}) {
      if (!Object.hasOwn(schemas, name)) throw new Error('未知 CDS 工程规划工具');
      const parsed = schemas[name].safeParse(input);
      if (!parsed.success) throw new Error('工程规划参数无效，请检查工具契约');
      if (!(await listTools()).some(tool => tool.name === name)) throw new Error('当前项目未授权这个工程规划操作');
      if (name === 'cds_planning_read') return read(parsed.data);
      if (name === 'cds_planning_request_confirmation' || name === 'cds_planning_wait_confirmation') return followConfirmation(parsed.data);
      let payload;
      if (name === 'cds_planning_propose') payload = { type: 'proposal.submit', ...parsed.data };
      else if (name === 'cds_planning_record_debt') payload = { type: 'debt.create', ...parsed.data };
      else if (name === 'cds_planning_capture_decision') payload = { type: 'decision.capture', ...parsed.data };
      else {
        const { action, ...rest } = parsed.data;
        payload = { type: `milestone.${action}`, ...rest };
      }
      let result;
      try { result = scope(await request('POST', '/commands', payload)); } catch (error) {
        if (error instanceof Error && /请求失败或超时|返回非 JSON/.test(error.message)) {
          throw new Error('CDS 未返回可确认的提交结果；检查连接后使用相同 requestId 和内容重试');
        }
        throw error;
      }
      scope(result.result);
      if (typeof result.result.id !== 'string' || !result.result.id || typeof result.reused !== 'boolean') {
        throw new Error('CDS 返回的工程规划回执不完整');
      }
      return result;
    },
  };
}
