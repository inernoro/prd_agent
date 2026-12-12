import fs from 'node:fs/promises';
import path from 'node:path';
import { fetch, FormData, EnvHttpProxyAgent } from 'undici';
import { z } from 'zod';

const designAcceptanceIssueCodes = new Set([
  'missing_acceptance_plan', 'missing_method', 'invalid_method', 'required_method', 'missing_reason',
  'missing_rule', 'invalid_dimension', 'missing_coverage', 'invalid_risk', 'coverage_conflict',
]);
const designAcceptanceIssueField = /^(?:acceptancePlan(?:\.(?:mece|compare|visual|regress|flow|human|smoke|debt)(?:\.reason)?)?|acceptance(?:\[[0-5]?[0-9]\]\.dimension)?|risks(?:\.(?:correctness|compatibility|performance|security|operations|experience)|\[[0-5]?[0-9]\](?:\.ruleIds)?)?)$/;

function designAcceptanceHints(issues) {
  if (!Array.isArray(issues)) return '';
  const hints = issues.slice(0, 100).flatMap(issue => {
    if (!issue || typeof issue.field !== 'string' || issue.field !== issue.field.trim() || !designAcceptanceIssueField.test(issue.field)
      || !designAcceptanceIssueCodes.has(issue.code)) return [];
    if (Object.hasOwn(issue, 'ruleId') && (typeof issue.ruleId !== 'string' || issue.ruleId !== issue.ruleId.trim() || !/^A-[0-9]{2,3}$/.test(issue.ruleId))) return [];
    return [`${issue.field}${issue.ruleId ? '（' + issue.ruleId + '）' : ''} ${issue.code}`];
  });
  return hints.length ? '。请检查 ' + hints.join('、') : '';
}

export const MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const id = z.string().trim().min(1).max(200);
const common = {
  title: z.string().trim().min(1).max(300).optional(),
  email: z.email().max(320).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
};
const userKeySchema = z.object({ provider: z.enum(['openai', 'anthropic', 'openrouter', 'deepseek']), model: id, apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), tokenLimit: z.number().int().min(4096).max(10000000).optional() }).strict();
const submitSchema = z.object({
  userKey: userKeySchema.optional(),
  zipPath: z.string().min(1).optional(),
  githubUrl: z.url().optional(),
  branchId: id.optional(),
  ref: z.string().min(1).max(250).optional(),
  excludePatterns: z.array(z.string().max(250)).max(100).optional(),
  ...common,
}).strict().refine((input) => [input.zipPath, input.githubUrl, input.branchId].filter(Boolean).length === 1, {
  message: 'zipPath、githubUrl 与 branchId 必须且只能提供一个',
}).refine((input) => !input.ref || Boolean(input.githubUrl), { message: '只有 GitHub 来源接受仓库 ref' });
const uploadSchema = z.object({ filePath: z.string().min(1), title: common.title.unwrap(), idempotencyKey: common.idempotencyKey }).strict();
const getSchema = z.object({ taskId: id, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(), query: z.string().max(300).optional() }).strict();
const listSchema = z.object({ includeBranches: z.boolean().optional() }).strict();
const inputSchemas = {
  cds_code_review_submit: submitSchema,
  cds_code_review_get: getSchema,
  cds_code_review_list: listSchema,
  cds_code_review_report_upload: uploadSchema,
};

const stringProperty = (description, extra = {}) => ({ type: 'string', description, ...extra });
export const TOOLS = [
  {
    name: 'cds_code_review_submit',
    title: '发起 CDS 代码审查',
    description: '提交工作区内 ZIP、GitHub 地址或当前 CDS 项目分支 ID（三选一）。分支 ID 通过 list(includeBranches=true) 获取。异步返回任务，报告归档 CDS；仅提供 email 时额外发送邮件。不执行项目脚本。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        zipPath: stringProperty('工作区内本地 ZIP 路径，不能指向服务器文件'),
        githubUrl: stringProperty('https://github.com/owner/repo 地址'),
        branchId: stringProperty('当前 CDS 项目内的分支 ID，由 list(includeBranches=true) 获取；准备源码时同步并固定提交 SHA'),
        ref: stringProperty('仅 GitHub 来源使用的分支、标签或提交'),
        title: stringProperty('审查任务名称'),
        excludePatterns: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 250 } },
        userKey: { type: 'object', additionalProperties: false, required: ['provider', 'model', 'apiKeyEnv'], properties: { provider: { type: 'string', enum: ['openai', 'anthropic', 'openrouter', 'deepseek'] }, model: stringProperty('供应商模型名称'), apiKeyEnv: stringProperty('本地环境变量名；桥接读取 Key 后上传，不把明文 Key 传给 MCP 客户端'), tokenLimit: { type: 'integer', minimum: 4096, maximum: 10000000 } } },
        email: stringProperty('可选报告收件邮箱，提供即授权本次任务发送邮件'),
        idempotencyKey: stringProperty('可选重试幂等键，相同提交重试时复用'),
      },
      oneOf: [{ required: ['zipPath'] }, { required: ['githubUrl'] }, { required: ['branchId'] }],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'cds_code_review_get', title: '查询代码审查任务',
    description: '查看当前项目的审查进度、结构化问题、覆盖范围、报告链接与投递状态。首次整理返回 resultLoading=true 时继续查询同一任务；不会重试审查。问题默认每页 50 条，按 nextOffset 继续读取。',
    inputSchema: { type: 'object', properties: { taskId: stringProperty('任务 ID'),
      offset: { type: 'integer', minimum: 0, description: '问题分页起点，默认 0' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页问题数，默认 50' },
      severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] }, query: stringProperty('搜索问题或文件路径') }, required: ['taskId'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'cds_code_review_list', title: '列出代码审查任务',
    description: '只查询当前凭据绑定项目的审查任务和报告关联；includeBranches=true 时附带可选 CDS 分支 ID 与名称。',
    inputSchema: { type: 'object', properties: { includeBranches: { type: 'boolean', description: '同时读取当前项目可审查的 CDS 分支' } }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'cds_code_review_report_upload', title: '上传已有代码审查报告',
    description: '将工作区内已有的 HTML 或 Markdown 报告上传到当前项目的代码审查报告栏目，不重新执行审查，默认不公开分享。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['filePath', 'title'],
      properties: {
        filePath: stringProperty('工作区内的 .html/.htm/.md/.markdown 文件路径'),
        title: stringProperty('报告标题'),
        idempotencyKey: stringProperty('可选上传幂等键'),
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

/** Mirrors cdscli's git-root discovery, including worktrees whose .git is a file. */
export async function workspaceRoot(start = process.cwd()) {
  const cwd = path.resolve(start);
  let candidate = cwd;
  while (true) {
    try { await fs.stat(path.join(candidate, '.git')); return candidate; } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取工作区 Git 标记');
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return cwd;
    candidate = parent;
  }
}

export async function readProjectCredentials(cwd = process.cwd()) {
  const root = await fs.realpath(await workspaceRoot(cwd));
  let raw;
  try { raw = JSON.parse(await fs.readFile(path.join(root, '.cds', 'credentials.json'), 'utf8')); }
  catch { throw new Error('无法读取当前项目 .cds/credentials.json，请先运行 cdscli connect'); }
  if (raw.version !== 1 || typeof raw.projectId !== 'string' || !raw.projectId.trim()
    || typeof raw.projectKey !== 'string' || !raw.projectKey.startsWith('cdsp_')
    || /[\r\n]/.test(raw.projectKey)) {
    throw new Error('需要版本 1 的项目级 CDS 凭据，请先运行 cdscli connect；不接受全局 bootstrap key');
  }
  let host;
  try {
    const value = typeof raw.host === 'string' ? raw.host.trim() : '';
    host = new URL(value.includes('://') ? value : `https://${value}`);
    if (host.username || host.password || host.search || host.hash || host.pathname !== '/') throw new Error();
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname);
    if (host.protocol !== 'https:' && !(host.protocol === 'http:' && local)) throw new Error();
  } catch { throw new Error('CDS host 必须为 HTTPS 地址；仅本机回环地址允许 HTTP'); }
  return { root, host: host.origin, projectId: raw.projectId.trim(), projectKey: raw.projectKey };
}

export async function localFile(credentials, filename, extensions, limit) {
  let resolved;
  try { resolved = await fs.realpath(path.resolve(credentials.root, filename)); }
  catch { throw new Error('本地上传文件不存在或不可读'); }
  const relative = path.relative(credentials.root, resolved);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)
    || relative.split(path.sep).some((part) => part === '.cds' || part === '.git')) {
    throw new Error('只能上传当前工作区内文件，不能穿越目录、上传凭据或通过软链接访问工作区外文件');
  }
  if (!extensions.includes(path.extname(resolved).toLowerCase())) throw new Error(`文件类型仅支持 ${extensions.join(', ')}`);
  let handle;
  try { handle = await fs.open(resolved, 'r'); }
  catch { throw new Error('本地上传文件不可读'); }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error(`上传文件必须非空且不超过 ${limit / 1024 / 1024} MiB`);
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = await handle.read(bytes, count, bytes.length - count, null);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    if (count > stat.size) throw new Error('上传文件在读取期间发生变化，请重试');
    return { bytes: bytes.subarray(0, count), name: path.basename(resolved) };
  } catch (error) {
    if (error.code) throw new Error('本地上传文件读取失败');
    throw error;
  } finally { await handle.close(); }
}

async function responseJson(response) {
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('CDS 响应超过允许大小');
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body ?? []) {
    length += chunk.length;
    if (length > MAX_RESPONSE_BYTES) throw new Error('CDS 响应超过允许大小');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error(`CDS 返回非 JSON 响应（HTTP ${response.status}）`); }
}

/** 与 cdscli 共用本工作区收到控制权时留下的会话标识；没有收到过就不带。 */
async function designSession(root) {
  try {
    const { session } = JSON.parse(await fs.readFile(path.join(root, '.cds', 'design-control.json'), 'utf8'));
    return typeof session === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(session) ? session : undefined;
  } catch { return undefined; }
}

export function createProjectApiClient(credentials, { fetchImpl = fetch, dispatcher } = {}) {
  const ownedDispatcher = dispatcher ?? new EnvHttpProxyAgent();
  async function request(method, endpoint, body) {
    const multipart = body instanceof FormData;
    const zip = Buffer.isBuffer(body);
    const session = credentials.root && /^\/api\/projects\/[^/]+\/design(?:[/?]|$)/.test(endpoint) ? await designSession(credentials.root) : undefined;
    let response;
    try {
      response = await fetchImpl(`${credentials.host}${endpoint}`, {
        method, redirect: 'error', dispatcher: ownedDispatcher,
        headers: {
          'Accept': 'application/json', 'User-Agent': 'curl/8.5.0 cds-code-review-mcp/1.0.0',
          'X-AI-Access-Key': credentials.projectKey, 'X-CDS-Agent': 'mcp',
          ...(session ? { 'X-CDS-Design-Session': session } : {}),
          ...(body && !multipart ? { 'Content-Type': zip ? 'application/zip' : 'application/json' } : {}),
        },
        body: body ? (multipart || zip ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch { throw new Error('CDS 请求失败或超时；请检查连接，不会跟随重定向发送凭据'); }
    const parsed = await responseJson(response);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('CDS 返回 JSON 对象格式错误');
    if (!response.ok) {
      // Upstream messages may echo SMTP passwords, model tokens or request data.
      // Keep the status actionable; detailed diagnostics stay in CDS's protected
      // audit log rather than being forwarded into the MCP conversation.
      if (response.status === 409 && parsed.error === 'plan_debt_closed') throw new Error('CDS HTTP 409: 请重新读取债务并选择仍未偿还的记录');
      if (response.status === 409 && parsed.error === 'design_intake_conflict') throw new Error('CDS HTTP 409: 请重新读取设计接入 intake，核对稿件、Git 目录和最新版本后再决定续版或新建');
      if (response.status === 409 && ['design_control_lost', 'design_control_held', 'design_control_changed'].includes(parsed.error)) {
        throw new Error('CDS HTTP 409: 这份稿件的控制权不在当前会话手上。先停下，不要接着写，用 cdscli design control 查看现在在谁手上');
      }
      if (response.status === 409 && parsed.error === 'design_git_source_required') throw new Error('CDS HTTP 409: 项目 Git 尚找不到该稿件的提交与目录，请同步提交后重试');
      if (response.status === 403 && parsed.error === 'design_project_credential_required') {
        throw new Error('CDS HTTP 403: CDS 收到的是实例凭据。请用工作区凭据自检并核对代理配置');
      }
      if (response.status === 404 && parsed.error === 'design_not_found') {
        throw new Error('CDS HTTP 404: 没有可访问的设计项目、稿件或附件。请核对 MCP 启动工作区与稿件编号');
      }
      if (response.status === 400 && parsed.error === 'G-11') {
        throw new Error('CDS HTTP 400: 稿件门禁 G-11 未通过，请补齐验收计划与覆盖维度' + designAcceptanceHints(parsed.issues) + '。');
      }
      if ((response.status === 400 || response.status === 413) && typeof parsed.error === 'string' && /^G-(?:0[1-9]|10)$/.test(parsed.error)) {
        throw new Error(`CDS HTTP ${response.status}: 稿件门禁 ${parsed.error} 未通过，请按设计接入规则修正后重试`);
      }
      const details = { 400: '参数不符合要求', 401: '项目凭据无效或已过期', 403: '当前项目无权访问此资源', 404: '任务或报告不存在', 409: '任务状态或幂等键冲突', 413: '上传超过大小限制', 429: '请求过于频繁', 502: '上游服务失败', 503: '服务未配置或不可用' };
      throw new Error(`CDS HTTP ${response.status}: ${details[response.status] ?? '请求失败，请查看 CDS 任务详情'}`);
    }
    return parsed;
  }
  return { request, async close() { if (!dispatcher) await ownedDispatcher.close(); } };
}

export function createBridge(credentials, options = {}) {
  const client = createProjectApiClient(credentials, options);
  const { request } = client;
  let supportedTools;
  const assertProject = (resource) => {
    if (!resource || resource.projectId !== credentials.projectId) throw new Error('CDS 返回资源与当前项目不匹配');
  };
  async function listTools() {
    // The shared CDS registry is authoritative about availability. Local tool
    // definitions only describe the bounded inputs this bridge understands.
    // Clear a previous catalog before refreshing so an invalid response cannot
    // leave a formerly enabled write tool callable.
    supportedTools = undefined;
    const capabilities = await request('GET', '/api/code-reviews/capabilities');
    if (!Array.isArray(capabilities.tools)
      || capabilities.tools.some((name) => typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name))
      || new Set(capabilities.tools).size !== capabilities.tools.length) {
      throw new Error('CDS 代码审查能力目录无效或与本地 MCP 版本不兼容，请更新服务或桥接');
    }
    supportedTools = new Set(capabilities.tools);
    return TOOLS.filter((tool) => supportedTools.has(tool.name));
  }
  return {
    listTools,
    async call(name, input = {}) {
      if (!Object.hasOwn(inputSchemas, name)) throw new Error('未知 CDS 代码审查工具');
      // Reject caller-supplied scope/credential overrides before any request.
      inputSchemas[name].parse(input);
      if (!supportedTools) await listTools();
      if (!supportedTools.has(name)) throw new Error('当前 CDS 能力目录未开放此代码审查工具');
      if (name === 'cds_code_review_submit') {
        const args = submitSchema.parse(input);
        if (args.userKey) {
          const capability = await request('GET', '/api/code-reviews/capabilities');
          if (capability.userKeyConfigured !== true || capability.userKeyBindingVersion !== 1) throw new Error('当前 CDS 不支持用户 Key 隔离，未提交审查或使用平台额度');
          const { apiKeyEnv, ...binding } = args.userKey;
          const apiKey = process.env[apiKeyEnv];
          if (!apiKey?.trim()) throw new Error('指定的本地 Key 环境变量未配置');
          args.userKey = { ...binding, apiKey };
        }
        let result;
        if (args.zipPath) {
          const file = await localFile(credentials, args.zipPath, ['.zip'], MAX_ZIP_BYTES);
          const form = new FormData();
          form.set('projectId', credentials.projectId);
          form.set('sourceType', 'zip');
          form.set('file', new Blob([file.bytes], { type: 'application/zip' }), file.name);
          for (const key of ['title', 'email', 'idempotencyKey']) if (args[key]) form.set(key, args[key]);
          if (args.excludePatterns) form.set('excludePatterns', JSON.stringify(args.excludePatterns));
          if (args.userKey) form.set('userKey', JSON.stringify(args.userKey));
          result = await request('POST', '/api/code-reviews', form);
        } else if (args.branchId) {
          const { zipPath: ignoredZip, githubUrl: ignoredGithub, ref: ignoredRef, ...rest } = args;
          result = await request('POST', '/api/code-reviews', { ...rest, projectId: credentials.projectId, sourceType: 'cds' });
        } else {
          const github = new URL(args.githubUrl);
          if (github.protocol !== 'https:' || github.hostname !== 'github.com' || github.port || github.username || github.password
            || github.search || github.hash || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(github.pathname)) {
            throw new Error('请输入 https://github.com/owner/repo 仓库地址');
          }
          const { zipPath: ignored, ...rest } = args;
          result = await request('POST', '/api/code-reviews', { ...rest, projectId: credentials.projectId, sourceType: 'github' });
        }
        assertProject(result.task);
        return result;
      }
      if (name === 'cds_code_review_get') {
        const args = getSchema.parse(input);
        const query = new URLSearchParams({ includeResult: '1' });
        for (const field of ['offset', 'limit', 'severity']) if (args[field] !== undefined) query.set(field, String(args[field]));
        if (args.query !== undefined) query.set('q', args.query);
        const result = await request('GET', `/api/code-reviews/${encodeURIComponent(args.taskId)}?${query}`);
        assertProject(result.task);
        if (result.task.id !== args.taskId) throw new Error('CDS 返回任务与请求不匹配');
        if (result.result) {
          assertProject(result.result);
          if (result.result.taskId !== args.taskId) throw new Error('CDS 返回问题与请求任务不匹配');
        }
        if (result.task.modelCredential?.source === 'user') {
          try { result.usage = await request('GET', `/api/code-reviews/${encodeURIComponent(args.taskId)}/usage`); } catch { result.usageUnavailable = true; }
        }
        return result;
      }
      if (name === 'cds_code_review_list') {
        const args = listSchema.parse(input);
        const result = await request('GET', `/api/code-reviews?projectId=${encodeURIComponent(credentials.projectId)}`);
        if (!Array.isArray(result.tasks)) throw new Error('CDS 返回任务列表格式错误');
        result.tasks.forEach(assertProject);
        if (args.includeBranches) {
          const value = await request('GET', `/api/code-reviews/branches?projectId=${encodeURIComponent(credentials.projectId)}`);
          if (!Array.isArray(value.branches) || value.branches.some(branch => !branch || typeof branch.id !== 'string' || typeof branch.branch !== 'string')) throw new Error('CDS 返回分支列表格式错误');
          result.branches = value.branches.map(({ id, branch, status }) => ({ id, branch, status }));
        }
        return result;
      }
      if (name === 'cds_code_review_report_upload') {
        const args = uploadSchema.parse(input);
        const file = await localFile(credentials, args.filePath, ['.html', '.htm', '.md', '.markdown'], MAX_REPORT_BYTES);
        const format = /\.(md|markdown)$/i.test(file.name) ? 'md' : 'html';
        const form = new FormData();
        form.set('projectId', credentials.projectId);
        form.set('title', args.title);
        form.set('format', format);
        form.set('file', new Blob([file.bytes], { type: format === 'md' ? 'text/markdown' : 'text/html' }), file.name);
        if (args.idempotencyKey) form.set('idempotencyKey', args.idempotencyKey);
        const result = await request('POST', '/api/code-reviews/reports', form);
        assertProject(result.report);
        return result;
      }
      throw new Error('未知 CDS 代码审查工具');
    },
    async close() { await client.close(); },
  };
}
