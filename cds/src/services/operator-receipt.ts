// One projection for POST, polling, missed-event recovery and the owner inbox.
// Do not forward driver errors, operation arguments, output or caller-controlled IDs.
import { RESTORE_LOGS } from './release-log-repair.js';
import type { PendingRequest } from './operator-approval.js';
import { hostProbeNames, operatorOpRegistry } from './operator-console.js';

const library = ['projectId', 'branchId', 'profileId', 'resourceId', 'database', 'commitSha'] as const;
export const maintenanceArgs = {
  'database.sqlserver-retire': [...library, 'startedAt'],
  'database.sqlserver-close': [...library, 'failedRunId', 'backupId'],
  'database.sqlserver-reads': [...library, 'readTables'],
  'database.sqlserver-examples': [...library, 'insertTables', 'expectedRows', 'toolBuild'],
} as const;
export type MaintenanceOp = keyof typeof maintenanceArgs;
export function isMaintenanceOp(id: string): id is MaintenanceOp {
  return Object.hasOwn(maintenanceArgs, id);
}

export const SQLSERVER_UPGRADE = 'database.sqlserver-upgrade';
export const sqlServerUpgradeArgs = ['projectId', 'branchId', 'profileId', 'resourceId', 'database',
  'commitSha', 'history', 'tables', 'readTables'] as const;
export const SQLSERVER_PREVIEW = 'database.sqlserver-preview';
export const sqlServerPreviewArgs = ['projectId', 'branchId', 'profileId', 'resourceId', 'configResourceId',
  'redisResourceId', 'database', 'mode', 'login', 'ownerProperty', 'readTables'] as const;

export function isDatabaseOp(id: string) {
  return isMaintenanceOp(id) || id === 'database.sql' || id === 'database.mongo' || id === SQLSERVER_PREVIEW || id === SQLSERVER_UPGRADE;
}

const databaseMessages = {
  sqlserver_review_required: '未能核实已过期的失败部署、原备份、事务或授权。保留原记录，核实后再处理。',
  sqlserver_maintenance_unknown: '未确认执行或撤权结果。请核对原申请、库绑定和临时身份，禁止重放。',
  sqlserver_examples_timer: '未能安排临时账号自动回收。未创建账号或写入样本，请修复回收服务后重新申请。',
  sqlserver_examples_unavailable: '未核实同提交的独立工具。请检查镜像、入口和项目仓库读取权限。CNB 需要构建摘要和 DLL 名。',
  sqlserver_examples_pending: '上次样本写入或撤权结果尚待核实，禁止再次写入。',
  sqlserver_upgrade_binding: '未找到已完成初始化的原库绑定。请核对项目、分支、服务和库名，勿重新初始化。',
  sqlserver_upgrade_drift: '实际迁移历史或表结构与升级计划不一致。请重新核验原库和目标迁移，保留原数据。',
  sqlserver_upgrade_active: '该库已有待交付或执行中的升级。请核对原申请和部署结果，勿重复提交。',
  sqlserver_upgrade_backup: '原库备份或校验未通过，未交付迁移连接。请核查 SQL Server 备份目录和可用空间。',
  sqlserver_upgrade_unknown: '升级结果未确认。请核实备份、迁移历史和授权，勿重复执行。',
  sqlserver_preview_invalid: '请检查预览库、登录名、归属属性与 dbo 表名。仅接受结构化参数，禁止提交 SQL 或凭据。',
  sqlserver_preview_config: '请核对预览分支、提交镜像、迁移开关、业务配置与项目 Redis 资源。',
  sqlserver_preview_local_only: '预览库初始化和迁移仅支持主控本机。请先核对分支所在的执行器。',
  sqlserver_preview_shared: '其他分支仍引用同一配置服务或目标库。请先隔离，停机不能解除共享。',
  sqlserver_preview_conflict: '未确认空库、独占访问或新账号可用。请核实库状态、已有对象、归属和登录名，勿清库或覆盖。',
  sqlserver_preview_unknown: '初始化结果未确认。请先核查库、账号和授权记录，禁止自动重放。',
  sqlserver_create_only: 'SQL Server 仅支持单条 CREATE DATABASE 建库申请。请核对库名，移除其他语句。',
  sqlserver_target_unavailable: '无法确认 SQL Server 实例。请检查资源、容器和运行状态。',
  sqlserver_client_unavailable: 'SQL Server 客户端不可用。请检查实例中的 sqlcmd。',
  sqlserver_auth_unavailable: '无法用受管凭据访问 SQL Server。请核对实例凭据与登录权限。',
  sqlserver_target_changed: 'SQL Server 审批目标已变化，本次未执行。请核实当前实例后重新申请。',
  sqlserver_database_exists: '目标数据库已存在。请核实归属和内容，停止重复建库。',
  sqlserver_execution_failed: 'SQL Server 建库结果未确认。请先核实实际库状态，禁止重放。',
} as const;
export type DatabaseReason = keyof typeof databaseMessages;
export class DatabaseApprovalError extends Error {
  constructor(readonly code: DatabaseReason) { super(databaseMessages[code]); }
}

export const messages = {
  ...databaseMessages,
  database_engine_unsupported: '该数据库不支持当前审批操作。请核实数据库引擎和可用操作。',
  preflight_failed: '提交前检查未通过。请核对资源、连接状态和操作内容，修正后再提交。',
  unknown_operation: '当前 CDS 不支持这项操作。请查询可申请操作后修正名称。',
  invalid_request: '请求参数不完整或格式错误。请按操作要求修正参数。',
  database_project_key_required: '数据库操作需要目标项目的 Agent Key。请切换到对应项目的密钥。',
  project_mismatch: '密钥与目标项目不匹配。请核实项目及分支归属。',
  operator_queue_full: '运维审批队列已满，未受理。可稍后再提交。',
  pending: '已进入审批队列。请按编号查询进度，勿重复提交。',
  approved: '已获批准，正在执行。请按编号查询结果，勿重复提交。',
  completed: '操作已执行成功。',
  rejected: '审批人已拒绝请求，未执行。请停止重复提交。',
  rejection_unknown: '记录中没有审批人或预检依据，无法确定拒绝环节。请核对原始记录。',
  expired: '请求在 24 小时内未获审批，已过期。仍需操作时，请重新申请。',
  host_stats_incomplete: '主机采集不完整，请核实缺失项，勿将缺失视为零负载。',
  shell_exit_nonzero: '命令返回非零退出码。请核实已生效的操作及退出原因，勿直接重放。',
  release_log_source_expired: '主控重启，待核对的日志原文已清除，未执行。请用原始备份重新申请。',
  release_log_snapshot_changed: '发布或原始窗口已变化，未补写。请重新读取发布详情和原始证据。',
  execution_failed: '操作执行失败。请核实实际状态和执行记录，避免重复执行。',
  execution_unknown: '执行结果未确认。请核实实际状态，禁止重放。',
  request_not_found: '未找到该运维记录。请用原凭据查询最近回执，勿直接重放。',
  forbidden: '无权查看该请求。请使用发起申请的凭据核对结果。',
  unauthorized: '未识别已验证的申请身份。请检查访问凭据。',
} as const;
export type PreflightReason = DatabaseReason | 'database_engine_unsupported' | 'preflight_failed' | 'unknown_operation';
export type ExecutionReason = DatabaseReason | 'shell_exit_nonzero' | 'host_stats_incomplete' | 'execution_unknown' | 'release_log_snapshot_changed';
type ReceiptCode = keyof typeof messages;
type ReceiptStatus = 'not_accepted' | 'pending' | 'approved' | 'completed' | 'rejected' | 'expired' | 'failed' | 'unknown';
type NextAction = 'poll' | 'done' | 'fix_request' | 'use_project_key' | 'check_access' | 'discover' |
  'retry_later' | 'stop' | 'request_again' | 'verify_result';

export const interruptedMessage = '服务重启后执行状态未知，请先核实实际结果，避免重复执行。';

function outcome(status: ReceiptStatus, code: ReceiptCode, nextAction: NextAction, retryable = false) {
  return { status, code, nextAction, retryable, message: messages[code] };
}

function blocked(code: PreflightReason | 'invalid_request' | 'project_mismatch' | 'database_project_key_required' |
  'operator_queue_full' | 'unauthorized') {
  switch (code) {
    case 'unknown_operation': return outcome('not_accepted', code, 'discover');
    case 'database_project_key_required':
    case 'project_mismatch': return outcome('not_accepted', code, 'use_project_key');
    case 'unauthorized':
    case 'sqlserver_auth_unavailable': return outcome('not_accepted', code, 'check_access');
    case 'operator_queue_full': return outcome('not_accepted', code, 'retry_later', true);
    case 'sqlserver_database_exists': return outcome('not_accepted', code, 'verify_result');
    default: return outcome('not_accepted', code, 'fix_request');
  }
}

export function noRequestReceipt(code: Parameters<typeof blocked>[0], opId?: string) {
  return { id: null, opId: opId ? operatorOpRegistry.get(opId)?.id ?? null : null, ...blocked(code) };
}

export function unreadableReceipt(code: 'request_not_found' | 'forbidden' | 'unauthorized') {
  return { id: null, opId: null, ...outcome('unknown', code, 'check_access') };
}

function verification(req: PendingRequest) {
  if (req.status !== 'completed' && req.status !== 'failed') return;
  const details = req.result?.details;
  if (isMaintenanceOp(req.opId) && req.status === 'completed' && details?.verified === true) {
    if (req.opId === 'database.sqlserver-retire' && details.revoked === true)
      return { kind: 'sqlserver_example_retired', revoked: true } as const;
    if (req.opId === 'database.sqlserver-close' && details.closedFailed === true)
      return { kind: 'sqlserver_failed_closed', closedFailed: true } as const;
    if (req.opId === 'database.sqlserver-reads' && Array.isArray(req.args?.readTables)
        && details.added === req.args.readTables.length && req.args.readTables.length > 0 && req.args.readTables.length <= 16)
      return { kind: 'sqlserver_reads', added: req.args.readTables.length } as const;
    if (req.opId === 'database.sqlserver-examples' && details.revoked === true && typeof details.rows === 'number'
        && Number.isInteger(details.rows) && details.rows > 0 && details.rows <= 1000 && details.rows === req.args?.expectedRows)
      return { kind: 'sqlserver_examples', rows: details.rows, revoked: true } as const;
  }
  if (req.opId === SQLSERVER_UPGRADE && req.status === 'completed' && details?.prepared === true) {
    return { kind: 'sqlserver_upgrade', prepared: true } as const;
  }
  if (req.opId === SQLSERVER_PREVIEW && req.status === 'completed' && details?.prepared === true) {
    return { kind: 'sqlserver_preview', prepared: true } as const;
  }
  if (req.opId === RESTORE_LOGS && req.status === 'completed' && details?.verified === true &&
    typeof details.runs === 'number' && Number.isSafeInteger(details.runs) && details.runs > 0 &&
    typeof details.lines === 'number' && Number.isSafeInteger(details.lines) && details.lines > 0 &&
    Array.isArray(req.args?.windows) && details.runs === req.args.windows.length &&
    details.lines === req.args?.missingLines) {
    return { kind: 'release_log_window', runs: details.runs, restored: details.lines, checked: true } as const;
  }
  if (req.opId === 'shell.run') {
    const exitCode = details?.exitCode;
    if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) {
      const stderr = details?.stderr;
      return { kind: 'process_exit', exitCode,
        ...(typeof stderr === 'string' && stderr.trim() ? { stderrPresent: true } : {}) } as const;
    }
  }
  if (req.opId === 'host.stats' && (req.status === 'completed' || req.executionReason === 'host_stats_incomplete')) {
    const missing = hostProbeNames.filter(name => {
      const value = details?.[name];
      return typeof value !== 'string' || value.startsWith('ERR:') || (name !== 'docker' && !value.trim());
    });
    return { kind: 'host_samples', observed: hostProbeNames.length - missing.length,
      missing, checked: req.hostProbesChecked === true } as const;
  }
}

function requestOutcome(req: PendingRequest, proof: ReturnType<typeof verification>) {
  switch (req.status) {
    case 'pending':
    case 'approved': return outcome(req.status, req.status, 'poll');
    case 'completed': {
      if ((isMaintenanceOp(req.opId) && !proof) ||
          (req.opId === RESTORE_LOGS && proof?.kind !== 'release_log_window') ||
          (req.opId === SQLSERVER_UPGRADE && proof?.kind !== 'sqlserver_upgrade') ||
          (req.opId === SQLSERVER_PREVIEW && proof?.kind !== 'sqlserver_preview')) {
        return outcome('unknown', 'execution_unknown', 'verify_result');
      }
      // Older controllers reported success on any shell exit, including nonzero.
      if (req.opId === 'shell.run') {
        if (proof?.kind !== 'process_exit') return outcome('unknown', 'execution_unknown', 'verify_result');
        if (proof.exitCode !== 0) return outcome('failed', 'shell_exit_nonzero', 'verify_result');
        if (proof.stderrPresent) return {
          ...outcome('completed', 'completed', 'verify_result'),
          message: '进程退出码为零，但有标准错误输出。请核实目标是否生效，勿直接重放。',
        };
      }
      if (proof?.kind === 'host_samples' && proof.missing.length > 0) {
        return outcome('failed', 'host_stats_incomplete', 'verify_result');
      }
      return outcome('completed', 'completed', 'done');
    }
    case 'expired': return outcome('expired',
      req.opId === RESTORE_LOGS && req.error === messages.release_log_source_expired ? 'release_log_source_expired' : 'expired',
      'request_again', true);
    case 'rejected':
      if (!req.approvedBy && (req.preflightReason || (!req.rejectedAt && req.error))) {
        const code = req.preflightReason;
        return blocked(code && Object.hasOwn(messages, code) ? code : 'preflight_failed');
      }
      return outcome('rejected', req.approvedBy ? 'rejected' : 'rejection_unknown', 'stop');
    case 'failed': {
      const code = req.executionReason;
      if (code === 'sqlserver_maintenance_unknown' || code === 'sqlserver_execution_failed' || code === 'sqlserver_preview_unknown' || code === 'sqlserver_upgrade_unknown') return outcome('unknown', code, 'verify_result');
      if (code === 'execution_unknown' || req.error === interruptedMessage) {
        return outcome('unknown', 'execution_unknown', 'verify_result');
      }
      return outcome('failed', code && Object.hasOwn(messages, code) ? code : 'execution_failed', 'verify_result');
    }
    default: return outcome('unknown', 'execution_unknown', 'verify_result');
  }
}

export function operatorReceipt(req: PendingRequest) {
  const proof = verification(req);
  return {
    id: req.id, opId: operatorOpRegistry.get(req.opId)?.id ?? null,
    requestedAt: req.requestedAt,
    updatedAt: req.finishedAt || req.rejectedAt || req.startedAt || req.approvedAt || req.requestedAt,
    ...requestOutcome(req, proof),
    ...(proof ? { verification: proof } : {}),
  };
}
