import type { IShellExecutor } from '../types.js';
import { DatabaseApprovalError, sqlServerPreviewArgs } from './operator-receipt.js';
import { sqlServerClient, validatedName } from './sqlserver-database-approval.js';

type PreviewArgs = Record<Exclude<typeof sqlServerPreviewArgs[number], 'mode' | 'readTables'>, string> & {
  mode: 'existing' | 'create';
  readTables: string[];
};

const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const guidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const invalid = () => new DatabaseApprovalError('sqlserver_preview_invalid');
const conflict = () => new DatabaseApprovalError('sqlserver_preview_conflict');

export function previewArgs(args: Record<string, unknown> = {}): PreviewArgs {
  if (Object.keys(args).length !== sqlServerPreviewArgs.length ||
      !sqlServerPreviewArgs.every(k => Object.hasOwn(args, k) && (k === 'readTables' || typeof args[k] === 'string'))) throw invalid();
  const a = args as PreviewArgs;
  try { validatedName(a.database); } catch { throw invalid(); }
  if (previewOwner(a).length > 400 || ![a.projectId, a.branchId, a.profileId].every(s => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(s))
      || ![a.resourceId, a.configResourceId, a.redisResourceId].every(s => /^infra:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s))
      || new Set([a.resourceId, a.configResourceId, a.redisResourceId]).size !== 3
      || !identifier.test(a.login) || /^(sa|dbo|sys|guest|public|sysadmin|information_schema)$/i.test(a.login)
      || !identifier.test(a.ownerProperty) || !['existing', 'create'].includes(a.mode)
      || !Array.isArray(a.readTables) || !a.readTables.length || a.readTables.length > 16
      || !a.readTables.every(t => typeof t === 'string' && /^dbo\.[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(t)
        && !/^dbo\.__EFMigrationsHistory$/i.test(t))
      || new Set(a.readTables.map(t => t.toLowerCase())).size !== a.readTables.length) throw invalid();
  return a;
}

export function previewOwner(a: PreviewArgs) {
  return [a.projectId, a.branchId, a.resourceId].join('|');
}

export type Plan = PreviewArgs & { containerId: string; migrationLogin: string };
export interface PreparedDatabase { guid: string; businessSid: string; migrationSid: string }

// Use a single local connection. Never include sqlcmd output (including errors
// echoing part of a batch) in an approval, a deploy log or an API response.
export async function batch(shell: IShellExecutor, id: string, sql: string, beforeStart: () => void, write = false) {
  const failure = write ? 'sqlserver_preview_unknown' : 'sqlserver_preview_conflict';
  const result = await sqlServerClient(shell, id, beforeStart, `exec "$client" -S tcp:127.0.0.1,1433 -d master -U sa -C -b -x -l 5 -t 75 -h -1 -w 4096 -W <<'CDS_BATCH'
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET LOCK_TIMEOUT 5000;
${sql}
GO
CDS_BATCH
`, 85_000, failure);
  if (result.exitCode !== 0) {
    if (/\bMsg 18456,|Login failed for user/i.test(result.stdout + result.stderr)) throw new DatabaseApprovalError('sqlserver_auth_unavailable');
    throw new DatabaseApprovalError(failure);
  }
  return result.stdout.split(/\r?\n/).map(line => line.trim());
}

function noLogins(p: Plan) {
  return `IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name IN (N'${p.login}', N'${p.migrationLogin}'))
  THROW 51000, 'Login conflict', 1;`;
}

function empty(p: Plan, expected?: string) {
  if (expected && !guidPattern.test(expected)) throw conflict();
  return `${noLogins(p)}
IF DB_ID() <= 4 OR DB_NAME() <> N'${p.database}'
  OR NOT EXISTS (SELECT 1 FROM sys.databases WHERE database_id = DB_ID() AND state = 0 AND is_read_only = 0
    AND is_trustworthy_on = 0 AND is_db_chaining_on = 0 AND source_database_id IS NULL AND user_access = 0)
  OR EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE is_user_process = 1 AND session_id <> @@SPID AND database_id = DB_ID())
  OR EXISTS (SELECT 1 FROM sys.objects WHERE is_ms_shipped = 0)
  OR EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1)
  OR EXISTS (SELECT 1 FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383)
  OR EXISTS (SELECT 1 FROM sys.triggers WHERE is_ms_shipped = 0)
  OR EXISTS (SELECT 1 FROM sys.database_principals WHERE principal_id > 4 AND is_fixed_role = 0)
  OR EXISTS (SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id = DATABASE_PRINCIPAL_ID(N'public')
    AND state IN ('G','W') AND ((class = 3 AND major_id = SCHEMA_ID(N'dbo'))
      OR (class = 0 AND permission_name IN ('SELECT','INSERT','UPDATE','DELETE','EXECUTE','ALTER','CONTROL','CREATE TABLE'))))
  OR EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0)
  THROW 51000, 'Not a dedicated empty database', 1;
DECLARE @dbid uniqueidentifier = (SELECT database_guid FROM sys.database_recovery_status WHERE database_id = DB_ID());
IF @dbid IS NULL${expected ? ` OR @dbid <> '${expected}'` : ''} THROW 51000, 'Database changed', 1;`;
}

export async function checkEmptyDatabase(shell: IShellExecutor, p: Plan, beforeStart: () => void) {
  const sql = p.mode === 'create' ? `${noLogins(p)}
IF DB_ID(N'${p.database}') IS NOT NULL THROW 51000, 'Database exists', 1;
SELECT 'CDS_EMPTY:absent';` : `USE [${p.database}];
${empty(p)}
SELECT 'CDS_EMPTY:' + CONVERT(varchar(36), @dbid);`;
  const lines = await batch(shell, p.containerId, sql, beforeStart);
  const guid = lines.find(s => s.startsWith('CDS_EMPTY:'))?.slice('CDS_EMPTY:'.length);
  if (!guid || !(p.mode === 'create' ? guid === 'absent' : guidPattern.test(guid))) throw conflict();
  return guid;
}

export function literal(password: string) {
  // sqlcmd uses a quoted here-document with substitution disabled. In particular,
  // no credential can terminate a line or introduce a client command.
  if (!/^[\x20-\x7e]{8,128}$/.test(password)) throw new DatabaseApprovalError('sqlserver_preview_config');
  return "N'" + password.replaceAll("'", "''") + "'";
}

export async function prepareDatabase(shell: IShellExecutor, p: Plan, approved: string, beforeStart: () => void,
  businessPassword: string, migrationPassword: string) {
  if (p.mode === 'existing' ? !guidPattern.test(approved) : approved !== 'absent') throw conflict();
  const create = p.mode === 'create' ? `${noLogins(p)}
CREATE DATABASE [${p.database}];
GO
` : '';
  const sql = `${create}USE [${p.database}];
BEGIN TRANSACTION;
DECLARE @rc int;
EXEC @rc = sys.sp_getapplock @Resource = N'CDS:preview-init', @LockMode = 'Exclusive', @LockTimeout = 5000;
IF @rc < 0 THROW 51000, 'Busy', 1;
${empty(p, p.mode === 'existing' ? approved : undefined)}
CREATE LOGIN [${p.login}] WITH PASSWORD = ${literal(businessPassword)}, DEFAULT_DATABASE = [${p.database}], CHECK_POLICY = ON;
CREATE LOGIN [${p.migrationLogin}] WITH PASSWORD = ${literal(migrationPassword)}, DEFAULT_DATABASE = [${p.database}], CHECK_POLICY = ON;
CREATE USER [${p.login}] FOR LOGIN [${p.login}] WITH DEFAULT_SCHEMA = [dbo];
CREATE USER [${p.migrationLogin}] FOR LOGIN [${p.migrationLogin}] WITH DEFAULT_SCHEMA = [dbo];
GRANT CREATE TABLE, VIEW DEFINITION TO [${p.migrationLogin}];
GRANT ALTER, REFERENCES, SELECT, INSERT ON SCHEMA::[dbo] TO [${p.migrationLogin}];
EXEC @rc = sys.sp_addextendedproperty @name = N'${p.ownerProperty}', @value = N'${previewOwner(p)}';
IF @rc <> 0 THROW 51000, 'Owner not recorded', 1;
DECLARE @business varchar(32) = CONVERT(varchar(32), SUSER_SID(N'${p.login}'), 2);
DECLARE @migration varchar(32) = CONVERT(varchar(32), SUSER_SID(N'${p.migrationLogin}'), 2);
IF @business IS NULL OR @migration IS NULL OR @business = @migration THROW 51000, 'Login missing', 1;
COMMIT TRANSACTION;
SELECT 'CDS_PREPARED:' + CONVERT(varchar(36), @dbid) + ':' + @business + ':' + @migration;`;
  const lines = await batch(shell, p.containerId, sql, beforeStart, true);
  const [, guid, businessSid, migrationSid] = lines.find(s => s.startsWith('CDS_PREPARED:'))?.split(':') || [];
  if (!guidPattern.test(guid) || (p.mode === 'existing' && guid !== approved) ||
      ![businessSid, migrationSid].every(s => /^[a-f0-9]{32}$/i.test(s)) || businessSid === migrationSid) {
    throw new DatabaseApprovalError('sqlserver_preview_unknown');
  }
  return { guid, businessSid, migrationSid };
}

export function verify(p: Plan, db: PreparedDatabase) {
  if (!guidPattern.test(db.guid) || ![db.businessSid, db.migrationSid].every(s => /^[a-f0-9]{32}$/i.test(s))) throw conflict();
  return `IF NOT EXISTS (SELECT 1 FROM sys.database_recovery_status WHERE database_id = DB_ID() AND database_guid = '${db.guid}')
  OR NOT EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0 AND name = N'${p.ownerProperty}'
    AND CONVERT(varbinary(max), CONVERT(nvarchar(1000), value)) = CONVERT(varbinary(max), N'${previewOwner(p)}'))
  ${[ [p.login, db.businessSid], [p.migrationLogin, db.migrationSid] ].map(([login, sid]) =>
    `OR NOT EXISTS (SELECT 1 FROM sys.database_principals u JOIN sys.sql_logins l ON u.sid = l.sid
    WHERE u.name = N'${login}' AND l.name = N'${login}' AND u.sid = 0x${sid} AND l.is_disabled = 0
    AND IS_SRVROLEMEMBER('sysadmin', l.name) = 0)`).join('\n  ')}
  THROW 51000, 'Approval target changed', 1;`;
}

export async function verifyPreviewDatabase(shell: IShellExecutor, p: Plan, db: PreparedDatabase, beforeStart: () => void) {
  const lines = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
SELECT 'CDS_BOUND';`, beforeStart);
  if (!lines.includes('CDS_BOUND')) throw conflict();
}

// EF owns the schema. No DDL triggers and no schema-wide business role. Wait
// for the first migration and all declared base tables, then grant atomically.
export async function grantPreviewReads(shell: IShellExecutor, p: Plan, db: PreparedDatabase, beforeStart: () => void,
  proof?: { ready: string; validate: string }) {
  const tables = p.readTables.map(name => `[dbo].[${name.slice(4)}]`);
  const missing = ['[dbo].[__EFMigrationsHistory]', ...tables].map(t => `OBJECT_ID(N'${t}', N'U') IS NULL`).join(' OR ');
  const wait = `USE [${p.database}];
DECLARE @deadline datetime2 = DATEADD(second, 60, SYSUTCDATETIME());
WHILE ${missing}${proof ? ' OR NOT ' + proof.ready : ''} OR NOT EXISTS (SELECT 1 FROM sys.partitions
  WHERE object_id = OBJECT_ID(N'[dbo].[__EFMigrationsHistory]', N'U') AND index_id IN (0, 1) AND rows > 0)
BEGIN
  IF SYSUTCDATETIME() >= @deadline THROW 51000, 'Waiting for EF', 1;
  WAITFOR DELAY '00:00:01';
END;
SELECT 'CDS_EF_READY';`;
  if (!(await batch(shell, p.containerId, wait, beforeStart)).includes('CDS_EF_READY')) throw conflict();
  // The branch or its configuration may change while EF holds the Redis lock.
  // Use a separate dispatch so beforeStart runs again before the first GRANT.
  const sql = `USE [${p.database}];
BEGIN TRANSACTION;
${verify(p, db)}
IF ${missing} OR NOT EXISTS (SELECT 1 FROM [dbo].[__EFMigrationsHistory])
  THROW 51000, 'Missing migration', 1;
${proof?.validate ?? ''}
${tables.map(t => `GRANT SELECT ON OBJECT::${t} TO [${p.login}];`).join('\n')}
COMMIT TRANSACTION;
SELECT 'CDS_READS_GRANTED';`;
  const lines = await batch(shell, p.containerId, sql, beforeStart, true);
  if (!lines.includes('CDS_READS_GRANTED')) throw new DatabaseApprovalError('sqlserver_preview_unknown');
}
