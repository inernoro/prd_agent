/** Authoritative operation descriptions. Agent prose never determines the scope or risk. */
const fixed = {
  'host.stats': ['查看主机资源用量', '读取负载、内存、磁盘、进程和容器状态，不修改主机。'],
  'nginx.dump-config': ['读取网关生效配置', '导出完整 Nginx 配置，可能包含内部地址和敏感配置。不会重载网关。'],
  'nginx.tail-error-log': ['查看网关近期异常', '从最近 200 行日志中筛选最多 100 行异常，可能包含请求信息。'],
  'nginx.reload': ['重新加载网关配置', '新配置将影响通过此网关的服务。执行后请核对路由和连接。'],
  'nginx.disable-upstream-keepalive': ['关闭网关到 cds_master 的连接复用', '修改 Nginx 配置并检查、重载。新建连接次数可能增加。'],
  'cds.migrate-to-supervisor': ['切换 CDS 启动管理方式', '停用原 systemd 服务，改用后台守护进程并写入开机任务。可能中断服务。'],
  'shell.run': ['在 CDS 主机上执行命令', '可能修改文件、数据或服务。请核对命令，系统无法保证只读。'],
  'maintenance.build-index': ['创建已发布的 MongoDB 索引', '构建索引会占用数据库资源。'],
  'release.restore-logs': ['补回缺失的发布日志', '仅补回已核对的日志前缀，保留现有发布状态。'],
  'database.sqlserver-retire': ['复核并回收样本任务账号', '只回收原任务的独立账号，不改业务账号，不确认写入成功，不自动重新导入。'],
  'database.sqlserver-close': ['按失败收尾已过期的预览库升级', '复核备份、事务、结构和读权，轮换迁移密码并解除旧单占用。请另核对原样本，历史部署仍为失败。'],
  'database.sqlserver-reads': ['给预览服务增加指定表查询权', '保留原授权，持续增加业务账号的 SELECT。网页查表范围和期限不变。'],
  'database.sqlserver-examples': ['在预览库追加一批样本', '独立工具仅执行一次 examples，临时账号限指定表 SELECT 和 INSERT。核实写入和撤权前禁止重跑。'],
  'database.sqlserver-upgrade': ['升级已绑定的 SQL Server 预览库', '将迁移与当前提交绑定，批准不会自动部署。'],
} as const;

const mongoActions = {
  insertOne: ['新增 1 条文档', '批准后写入一条文档，重复提交可能产生新数据。'],
  updateMany: ['批量修改文档', '更新所有匹配文档。请核对筛选条件和更新字段，实际数量未知。'],
  deleteMany: ['批量删除文档', '删除所有匹配文档，实际数量未知。请确认备份和恢复方式。'],
  createCollection: ['创建空集合', '只创建集合，不导入文档。'],
  dropCollection: ['删除整个集合', '集合、文档及索引会一并删除。请确认已有可用备份。'],
} as const;

export function operatorReview(opId: string, args: Record<string, unknown> = {}) {
  const target = args.databaseTarget as { runtime?: string; database?: string } | undefined;
  const write = args.write as { collection?: string; action?: string; filter?: unknown } | undefined;
  const create = opId === 'database.sql' && target?.runtime === 'sqlserver';
  const once = create || ['maintenance.build-index', 'release.restore-logs', 'database.sqlserver-preview',
    'database.sqlserver-retire', 'database.sqlserver-close', 'database.sqlserver-reads', 'database.sqlserver-examples', 'database.sqlserver-upgrade'].includes(opId);
  const read = ['host.stats', 'nginx.dump-config', 'nginx.tail-error-log'].includes(opId);
  let scope = '当前 CDS 主机';
  let template: readonly [string, string] | undefined = Object.hasOwn(fixed, opId) ? fixed[opId as keyof typeof fixed] : undefined;
  if (opId.startsWith('nginx.')) scope += ' / cds_nginx';
  if (opId === 'shell.run') scope += ' / root';
  if (opId.startsWith('database.') || opId === 'maintenance.build-index' || opId === 'release.restore-logs') {
    scope = [args.projectId, args.branchId, args.profileId, args.resourceId, target?.database || args.dbName || args.database,
      opId === 'database.mongo' && write?.collection].filter(Boolean).map(String).join(' / ') || '目标信息缺失';
  }
  if (opId === 'database.sqlserver-examples' && typeof args.expectedRows === 'number' && Array.isArray(args.insertTables)) {
    template = [fixed[opId][0], `预期给 ${args.insertTables.length} 张表追加 ${args.expectedRows} 行。临时账号仅可查询和新增，结束后核实撤权。结果不明请勿重跑。`];
  }
  if (opId === 'database.sqlserver-reads' && Array.isArray(args.readTables)) {
    template = [fixed[opId][0], `新增只读 ${args.readTables.length} 张表，持续生效。网页查表范围和期限不变。`];
  }
  if (opId === 'database.sqlserver-preview') template = [
    args.mode === 'create' ? '新建并初始化 SQL Server 预览库' : '初始化已有 SQL Server 空库',
    '核对业务账号与迁移账号的用途和可读表。'];
  if (opId === 'database.sql') template = create ? ['新建 SQL Server 数据库', '只建库，不创建业务表、登录或公网入口。']
    : target?.runtime === 'postgres' ? ['执行 PostgreSQL 语句', '可能改动数据或表结构，请确认事务边界和恢复方式。']
    : ['执行 MySQL 语句', '可能改动数据或表结构。中途失败时，部分语句可能已经提交。'];
  if (opId === 'database.mongo' && write?.action && Object.hasOwn(mongoActions, write.action)) {
    template = mongoActions[write.action as keyof typeof mongoActions];
    if (['updateMany', 'deleteMany'].includes(write.action) &&
        (!write.filter || !Object.keys(write.filter).length || (typeof write.filter === 'string' && /^\s*\{\s*\}\s*$/.test(write.filter)))) {
      template = [template[0], '筛选条件为空，影响整个集合。' + template[1]];
    }
  }
  return {
    title: template?.[0] ?? '核对未识别的操作', target: scope, impact: template?.[1] ?? '暂时无法确认影响，请先核实操作类型。',
    read, once, known: !!template,
    reuseLabel: opId === 'shell.run' ? '同一命令' : opId === 'database.sql' ? '同一 SQL'
      : opId === 'database.mongo' ? '同一写入' : '同一操作',
  };
}
