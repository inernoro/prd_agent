/**
 * 基础设施数据层操作（Railway 式「数据」面板的后端）
 *
 * 满足需求 #5/#6：对数据库的初始化与查看在 UI 内完成,而不是手动钻进容器。
 * backup/restore 已由 infra-backup.ts 覆盖,本文件补「查询 / 看结构 / 执行 init SQL」。
 *
 * API（项目级 infra,挂在 /api 下,与 infra-backup 同层）：
 *   POST /api/infra/:id/query     在该数据库执行一条只读/任意查询,返回文本输出
 *   GET  /api/infra/:id/schema    列出表 / 集合 / key（按类型给规范化查询）
 *   POST /api/infra/:id/init-sql  执行一段初始化 SQL/脚本（记破坏性操作）
 *
 * 设计要点（呼应 .claude/rules/compute-then-send.md 的「算/发」分离）：
 *   - buildInfraDataExec 是**纯函数**：给定 InfraService + 动作 + SQL,算出 docker exec
 *     的 argv + stdin + 需脱敏的密钥值。无 I/O,可在无 Docker 的环境单测（命令构造是最
 *     易错的部分）。
 *   - 路由处理只负责 spawn docker、喂 stdin、收 stdout、脱敏后返回（这部分需真实容器验证）。
 *
 * 安全：输出里出现的 infra 密码值统一脱敏；整个 /api 已在 CDS 鉴权之后。
 * 无 emoji（CLAUDE.md 规则 0）。
 */
import { Router } from 'express';
import { spawn } from 'node:child_process';
import type { StateService } from '../services/state.js';
import type { IShellExecutor, InfraService } from '../types.js';
import { isPreviewInstance, previewInstanceBlockedMessage } from '../services/preview-instance.js';
import { getActiveInfraLifecycleWatcher } from '../services/infra-lifecycle-watcher.js';
import { resolveEnvTemplates } from '../services/compose-parser.js';
import {
  buildSecureMongoDockerInvocation,
  buildSecureRedisDockerInvocation,
} from '../services/secure-database-cli.js';

export interface InfraDataRouterDeps {
  stateService: StateService;
  shell: IShellExecutor;
  /** Inline project-scope guard. No-op for admin/cookie auth; 403 for a project-scoped key reaching another project. */
  assertProjectAccess: (req: any, projectId: string) => { status: number; body: unknown } | null;
}

export type InfraDataKind = 'postgres' | 'mysql' | 'mongo' | 'redis' | 'clickhouse';
export type InfraDataAction = 'query' | 'schema' | 'init-sql';

/**
 * 从 Redis 容器启动命令（如 `redis-server --requirepass ${CDS_REDIS_PASSWORD}` 或数组形态）提取口令。
 * 官方 redis 镜像忽略 `REDIS_PASSWORD` 环境变量而走 `--requirepass`，仅读 `svc.env` 会漏掉密码触发 NOAUTH。
 */
export function extractRedisCommandPassword(
  command: string | string[] | undefined,
  vars?: Record<string, string>,
): string {
  if (!command) return '';
  if (Array.isArray(command)) {
    const resolved = command.map((part) => (vars ? resolveEnvTemplates({ v: String(part) }, vars).v : String(part)));
    for (let i = 0; i < resolved.length; i += 1) {
      const arg = resolved[i].trim();
      if (arg === '--requirepass' && i + 1 < resolved.length) {
        return resolved[i + 1] || '';
      }
      if (arg.startsWith('--requirepass=')) {
        return arg.slice('--requirepass='.length).replace(/^['"]|['"]$/g, '');
      }
    }
    return '';
  }
  const resolvedCmd = vars ? resolveEnvTemplates({ v: String(command) }, vars).v : String(command);
  const match = resolvedCmd.match(/(?:^|\s)--requirepass(?:\s+|=\s*)(?:'([^']*)'|"([^"]*)"|(\S+))/);
  if (!match) return '';
  const candidate = match[1] ?? match[2] ?? match[3] ?? '';
  return /\$\{[^}]+\}/.test(candidate) ? '' : candidate;
}

/** 按镜像名判定数据库类型;不支持的返回 null。 */
export function detectInfraDataKind(image: string): InfraDataKind | null {
  const l = (image || '').toLowerCase();
  if (l.includes('postgres') || l.includes('timescale')) return 'postgres';
  if (l.includes('mysql') || l.includes('mariadb')) return 'mysql';
  if (l.includes('mongo')) return 'mongo';
  if (l.includes('redis')) return 'redis';
  if (l.includes('clickhouse')) return 'clickhouse';
  return null;
}

/** schema 浏览的规范化查询（redis 特殊处理）。 */
const SCHEMA_QUERY: Record<Exclude<InfraDataKind, 'redis'>, string> = {
  postgres: "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2;",
  mysql: 'SHOW TABLES;',
  mongo: 'db.getCollectionNames();',
  clickhouse: 'SHOW TABLES;',
};

export interface InfraDataExec {
  kind: InfraDataKind;
  /** 传给 `docker` 的参数（argv[0] = 'exec'）。 */
  argv: string[];
  /** 通过 stdin 喂给容器内 CLI 的 SQL/命令（避免 shell 引号地狱）。 */
  stdin: string;
  /** 出现在输出里需要脱敏的密钥明文。 */
  secretValues: string[];
}

/**
 * 纯函数：算出对某 infra 执行数据操作的 docker exec 计划。
 * 不支持的类型 / 空 SQL 抛 Error,由调用方转 4xx。
 */
export function buildInfraDataExec(
  svc: InfraService,
  action: InfraDataAction,
  sql: string,
  /**
   * 项目的 CDS 派生变量表，用来把 env 里的 `${...}` 展开成真值。
   *
   * 不给的话就拿台账里的原样值——那正是 E40 踩到的坑：compose 导入的服务 env 里
   * 存的是模板（如 `MYSQL_USER=${CDS_MYSQL_USER}`），容器启动时会解析，而工作台
   * 直接把占位符当账号发出去，报 `Access denied for user '${CDS...'`。
   * 容器和数据都没问题，只有这条路把模板当字面量用了。
   */
  cdsVars?: Record<string, string>,
): InfraDataExec {
  const kind = detectInfraDataKind(svc.dockerImage);
  if (!kind) {
    throw new Error(`暂不支持对该类型基础设施执行数据操作（镜像 ${svc.dockerImage}）。支持：PostgreSQL / MySQL / MongoDB / Redis / ClickHouse。`);
  }
  const c = svc.containerName;
  // 与容器启动走同一套模板解析：启动时解析、查询时不解析，就会出现
  // 「库好好的、备份也通，只有工作台连不上」这种自相矛盾的现象。
  const rawEnv = svc.env || {};
  const env = cdsVars ? resolveEnvTemplates(rawEnv, cdsVars) : rawEnv;
  // 解析器对「解不出来」的模板返回**空字符串**，不是留下占位符。所以判据不能看
  // 「还有没有 ${...}」，得看「原本是模板、解析完却空了」——否则 MYSQL_USER 会悄悄
  // 变空再回落成 root，等于**静默换了个账号连库**，比报错更难查。
  const unresolved = Object.entries(rawEnv)
    .filter(([k, raw]) => /\$\{[^}]+\}/.test(String(raw)) && !String(env[k] ?? '').trim())
    .map(([k]) => k);
  if (unresolved.length > 0) {
    throw new Error(
      `服务 "${svc.id}" 的环境变量 ${unresolved.join('、')} 里的 \${...} 没有对应的 CDS 派生值，`
      + '无法拼出连接命令。请在项目环境变量里补上，或改成具体值。',
    );
  }
  const body = action === 'schema'
    ? (kind === 'redis' ? 'SCAN 0 COUNT 100' : SCHEMA_QUERY[kind])
    : sql;
  if (action !== 'schema' && !body.trim()) {
    throw new Error('SQL / 命令不能为空');
  }

  if (kind === 'postgres') {
    const user = env.POSTGRES_USER || 'postgres';
    const db = env.POSTGRES_DB || user;
    const pw = env.POSTGRES_PASSWORD || '';
    const argv = ['exec', '-i', '-e', `PGPASSWORD=${pw}`, c, 'psql', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off'];
    return { kind, argv, stdin: body, secretValues: [pw].filter(Boolean) };
  }
  if (kind === 'mysql') {
    const user = env.MYSQL_USER || 'root';
    const pw = (env.MYSQL_USER ? env.MYSQL_PASSWORD : env.MYSQL_ROOT_PASSWORD) || env.MYSQL_PASSWORD || env.MYSQL_ROOT_PASSWORD || '';
    const db = env.MYSQL_DATABASE || '';
    const argv = ['exec', '-i', c, 'mysql', `-u${user}`, ...(pw ? [`-p${pw}`] : []), '--table', ...(db ? [db] : [])];
    return { kind, argv, stdin: body, secretValues: [pw].filter(Boolean) };
  }
  if (kind === 'mongo') {
    const user = env.MONGO_INITDB_ROOT_USERNAME || '';
    const pw = env.MONGO_INITDB_ROOT_PASSWORD || '';
    // Connect to the app's configured database (not admin) so query/schema/init-sql
    // operate on the user's own data. The root user still authenticates via admin.
    const dbName = svc.dbName || env.MONGO_INITDB_DATABASE || 'app';
    const args = [
      '--host', 'localhost', '--port', '27017', dbName, '--quiet',
      ...(user ? ['--username', user, '--authenticationDatabase', 'admin'] : []),
    ];
    const invocation = buildSecureMongoDockerInvocation(c, 'mongosh', args, pw);
    return {
      kind,
      argv: invocation.argv,
      stdin: `${invocation.stdinPrefix}${body}`,
      secretValues: [pw].filter(Boolean),
    };
  }
  if (kind === 'redis') {
    // REDISCLI_AUTH 在容器内由 stdin 解码，不进入 docker argv / 进度日志；启用 ACL 用户（--aclfile）时同步携带 --user。
    const prefix = svc.id.toUpperCase().replace(/-/g, '_');
    const rawUser = (env.REDIS_USERNAME || env.REDIS_USER || cdsVars?.[`CDS_${prefix}_USER`] || (svc.id === 'redis' ? cdsVars?.CDS_REDIS_USER : '') || '').trim();
    const cliArgs = rawUser && rawUser !== 'default' ? ['--user', rawUser] : [];
    const pw = env.REDIS_PASSWORD || env.REDIS_PASS || env.REDISCLI_AUTH || cdsVars?.[`CDS_${prefix}_PASSWORD`] || (svc.id === 'redis' ? cdsVars?.CDS_REDIS_PASSWORD : '') || extractRedisCommandPassword(svc.command, cdsVars) || '';
    const invocation = buildSecureRedisDockerInvocation(c, cliArgs, pw);
    return {
      kind,
      argv: invocation.argv,
      stdin: `${invocation.stdinPrefix}${body}`,
      secretValues: [pw].filter(Boolean),
    };
  }
  // clickhouse
  const user = env.CLICKHOUSE_USER || 'default';
  const pw = env.CLICKHOUSE_PASSWORD || '';
  const db = env.CLICKHOUSE_DB || 'default';
  const argv = ['exec', '-i', c, 'clickhouse-client', '--user', user, ...(pw ? ['--password', pw] : []), '--database', db, '--multiquery'];
  return { kind, argv, stdin: body, secretValues: [pw].filter(Boolean) };
}

/** 把输出里出现的密钥明文替换成 ***。 */
export function maskSecretValues(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join('***');
  }
  return out;
}

export interface DockerExecResult {
  stdout: string;
  stderr: string;
  code: number;
  truncated: boolean;
}

export function runDockerExec(argv: string[], stdin: string, timeoutMs = 30_000, maxBytes = 256 * 1024): Promise<DockerExecResult> {
  // 预览实例守卫（Codex P2，2026-07-15）：本函数绕过 IShellExecutor 直接 spawn docker，
  // PreviewInstanceShellExecutor 的拦截罩不住它。数据面板 / init-sql / branches.ts 的
  // 数据库初始化全走这里，必须在唯一咽喉处补同一句拒绝，保证「预览实例禁 docker」完整。
  if (isPreviewInstance()) {
    return Promise.resolve({
      stdout: '',
      stderr: previewInstanceBlockedMessage('docker'),
      code: 1,
      truncated: false,
    });
  }
  return new Promise((resolve) => {
    const proc = spawn('docker', argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    // stderr 保留头 8KB + 滚动尾 8KB：长任务（dump/restore）的进度日志会刷满缓冲，
    // 只留头段会把最后出现的致命错误挤掉（复验 R3-P2 真实事故）
    let errHead = '';
    let errTail = '';
    const ERR_SEG = 8 * 1024;
    const composeErr = (): string => (errTail ? `${errHead}\n…[stderr 中段截断]…\n${errTail.slice(-ERR_SEG)}` : errHead);
    let truncated = false;
    let settled = false;
    const finish = (r: DockerExecResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* noop */ } finish({ stdout: out, stderr: composeErr() + '\n[超时] 操作被中止（30s）', code: -1, truncated }); }, timeoutMs);
    proc.stdout.on('data', (c: Buffer) => {
      if (out.length < maxBytes) out += c.toString();
      else truncated = true;
    });
    proc.stderr.on('data', (c: Buffer) => {
      const s = c.toString();
      if (errHead.length < ERR_SEG) errHead += s;
      else errTail = (errTail + s).slice(-ERR_SEG * 2);
    });
    proc.on('error', (e) => finish({ stdout: out, stderr: `${composeErr()}\n${e.message}`, code: -1, truncated }));
    proc.on('close', (code) => finish({ stdout: out, stderr: composeErr(), code: code ?? -1, truncated }));
    try { proc.stdin.write(stdin); proc.stdin.end(); } catch { /* noop */ }
  });
}

export function createInfraDataRouter(deps: InfraDataRouterDeps): Router {
  const { stateService, assertProjectAccess } = deps;
  const router = Router();

  async function handle(req: import('express').Request, res: import('express').Response, action: InfraDataAction): Promise<void> {
    // infra id 在多项目下并非全局唯一,带 ?project= 时按项目精确定位(也用于消歧)。
    const projectFilter = typeof req.query.project === 'string' ? req.query.project : null;
    // 省略 ?project= 且该 id 在多个项目存在时,拒绝"全局首个"猜测(admin/cookie 鉴权对所有项目
    // 放行,猜错就会在别的租户库上执行查询/init-sql)。要求显式指定项目。
    if (!projectFilter && stateService.getProjectInfraServicesById(req.params.id).length > 1) {
      res.status(400).json({ error: 'project_required', message: `基础设施 "${req.params.id}" 在多个项目中存在,请用 ?project=<projectId> 指定目标项目后再操作。` });
      return;
    }
    const svc = projectFilter
      ? (stateService.getInfraServicesForProject(projectFilter).find((s) => s.id === req.params.id) || null)
      : stateService.getInfraService(req.params.id);
    if (!svc) {
      res.status(404).json({ error: `基础设施服务不存在: ${req.params.id}` });
      return;
    }
    // 强制项目隔离:这些端点会执行任意查询/初始化 SQL 并回显数据库内容(含应用敏感数据),
    // 项目级 key 必须只能操作自己项目的基础设施,否则 403 project_mismatch。对 admin/cookie
    // 鉴权(无 cdsProjectKey)为 no-op——与 branches.ts / project-compose.ts 同一守卫。
    const mismatch = assertProjectAccess(req, svc.projectId);
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body as Record<string, unknown>);
      return;
    }
    if (svc.status !== 'running') {
      res.status(409).json({ error: `服务 "${svc.id}" 当前未运行（status=${svc.status}），请先启动再执行数据操作。` });
      return;
    }
    const sql = typeof req.body?.sql === 'string' ? req.body.sql : '';
    if (sql.length > 100 * 1024) {
      res.status(413).json({ error: 'SQL / 命令过长（上限 100KB）' });
      return;
    }
    let plan: InfraDataExec;
    try {
      plan = buildInfraDataExec(svc, action, sql, stateService.getCustomEnv(svc.projectId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    const trackedRuntime = plan.kind === 'mongo' ? 'mongodb' : plan.kind === 'redis' ? 'redis' : 'other';
    let job: Awaited<ReturnType<StateService['beginInfraMaintenanceJob']>>;
    try {
      job = await stateService.beginInfraMaintenanceJob({
        projectId: svc.projectId,
        serviceId: svc.id,
        runtime: trackedRuntime,
        kind: action === 'query' ? 'data-query' : action === 'schema' ? 'data-schema' : 'data-init',
      });
    } catch (error) {
      const rotating = (error as Error).message === 'infra_maintenance.credential_rotation_in_progress';
      res.status(rotating ? 409 : 500).json({
        error: rotating ? '基础设施正在轮换凭据，请等待轮换完成后再执行数据操作。' : '无法登记数据操作，未执行任何命令。',
      });
      return;
    }
    let completed = false;
    try {
      const r = await runDockerExec(plan.argv, plan.stdin);
      if (action === 'init-sql' && r.code === 0) {
        stateService.recordDestructiveOp({
          type: 'purge-database',
          summary: `对 ${svc.id} 执行初始化 SQL（${plan.kind}）`,
        });
      }
      completed = r.code === 0;
      res.json({
        kind: plan.kind,
        exitCode: r.code,
        truncated: r.truncated,
        output: maskSecretValues(r.stdout, plan.secretValues),
        error: r.code === 0 ? null : maskSecretValues(r.stderr, plan.secretValues),
      });
    } finally {
      await stateService.finishInfraMaintenanceJob(job.id, completed ? 'completed' : 'failed');
    }
  }

  // 生命周期取证（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md「CDS 复制集模式工程债务」 #17）：oom/die/kill/start 事件回看，
  // 区分 cgroup OOM / 外部 SIGKILL(exitCode 137 无 oom) / 进程自身退出
  router.get('/infra/:id/lifecycle-events', (req, res) => {
    const projectFilter = typeof req.query.project === 'string' ? req.query.project : null;
    if (!projectFilter && stateService.getProjectInfraServicesById(req.params.id).length > 1) {
      res.status(400).json({ error: 'project_required', message: `基础设施 "${req.params.id}" 在多个项目中存在,请用 ?project=<projectId> 指定` });
      return;
    }
    const svc = projectFilter
      ? (stateService.getInfraServicesForProject(projectFilter).find((s) => s.id === req.params.id) || null)
      : stateService.getInfraService(req.params.id);
    if (!svc) { res.status(404).json({ error: `基础设施服务不存在: ${req.params.id}` }); return; }
    const mismatch = assertProjectAccess(req, svc.projectId);
    if (mismatch) { res.status(mismatch.status).json(mismatch.body as Record<string, unknown>); return; }
    const watcher = getActiveInfraLifecycleWatcher();
    res.json({
      containerName: svc.containerName,
      watcherActive: !!watcher,
      events: watcher?.getEvents(svc.containerName) ?? [],
    });
  });

  router.post('/infra/:id/query', (req, res) => { void handle(req, res, 'query'); });
  router.get('/infra/:id/schema', (req, res) => { void handle(req, res, 'schema'); });
  router.post('/infra/:id/init-sql', (req, res) => { void handle(req, res, 'init-sql'); });

  return router;
}
