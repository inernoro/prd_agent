import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IShellExecutor } from '../types.js';
import { webReadLimits, webReadMinutes, type SqlWebAccess, type SqlWebRows, type SqlWebTable } from '../shared/sqlserver-web-read.js';
import { isSensitiveKey, looksLikeSecretBearingValue, maskSecrets } from './secret-masker.js';
import { sqlServerClient, validatedName } from './sqlserver-database-approval.js';
import type { previewReadGrants } from './sqlserver-preview.js';

type Grant = ReturnType<typeof previewReadGrants>[number];
export interface WebReadTarget {
  shell: IShellExecutor;
  containerId: string;
  scope: string;
  check: () => void;
  verifyBranch?: () => Promise<void>;
  /** null only for a verified human system administrator. */
  grants: Grant[] | null;
}
export class WebReadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const invalid = () => new WebReadError(400, '请从列表选择数据库、表和时长。网页只接受预设的只读查询。');
const expired = () => new WebReadError(410, '本次只读访问已结束或目标已变更，请重新选择数据库。');
const unavailable = () => new WebReadError(409, '未能读取 SQL Server。请检查库是否在线、表权限和实例中的 sqlcmd。');
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const identifier = /^[A-Za-z_][A-Za-z_0-9]{0,127}$/;
function safeDatabase(value: unknown) {
  try { return validatedName(value); } catch { throw invalid(); }
}

// Only fixed templates go to sqlcmd. Hex chunks keep Unicode and embedded newlines
// intact regardless of the terminal width or locale. Never forward client errors.
async function run(target: WebReadTarget, sql: string, check = target.check) {
  const result = await sqlServerClient(target.shell, target.containerId, check, `exec "$client" -S tcp:127.0.0.1,1433 -d master -U sa -C -b -x -l 5 -t 10 -w 8192 <<'CDS_READ'
SET NOCOUNT ON;
SET LOCK_TIMEOUT 3000;
SET DEADLOCK_PRIORITY LOW;
${sql}
IF @result IS NULL OR DATALENGTH(@result) > 2000000 THROW 51000, 'Unavailable result', 1;
DECLARE @hex varchar(max) = CONVERT(varchar(max), CONVERT(varbinary(max), @result), 2), @pos int = 1;
WHILE @pos <= LEN(@hex)
BEGIN
  -- sqlcmd can truncate long PRINT messages. Keep even the prefix below 512 bytes.
  PRINT 'CDS_READ:' + SUBSTRING(@hex, @pos, 480);
  SET @pos += 480;
END;
GO
CDS_READ
`, 18_000, 'sqlserver_target_unavailable');
  check();
  if (result.exitCode !== 0) throw unavailable();
  if (target.verifyBranch) {
    // Git may change while the query is queued or running. A session may in
    // turn end during this network read, so check its local state last.
    await target.verifyBranch();
    check();
  }
  const chunks = result.stdout.split(/\r?\n/).filter(s => s.startsWith('CDS_READ:')).map(s => s.slice(9));
  if (!chunks.length || chunks.some(chunk => !/^(?:[0-9A-Fa-f]{4}){1,120}$/.test(chunk))) throw unavailable();
  try { return JSON.parse(Buffer.from(chunks.join(''), 'hex').toString('utf16le')); }
  catch { throw unavailable(); }
}

function readGuard(database: string, grant?: Grant, expectedGuid?: string) {
  const id = expectedGuid ?? grant?.guid;
  if (id !== undefined && !guid.test(id)) throw expired();
  // Start a fresh batch in the target database. Its variables and literals must
  // share a collation even when master and the preview database differ.
  let sql = `USE [${safeDatabase(database)}];
GO
DECLARE @result nvarchar(max);
DECLARE @db uniqueidentifier = (SELECT database_guid FROM sys.database_recovery_status WHERE database_id = DB_ID());
IF DB_ID() <= 4 OR @db IS NULL ${id ? `OR @db <> '${id}'` : ''} THROW 51000, 'Target changed', 1;
`;
  if (grant) {
    if (!identifier.test(grant.login) || !identifier.test(grant.ownerProperty) || !/^[0-9a-f]{32}$/i.test(grant.sid)
        || !/^[a-zA-Z0-9_.:|-]+$/.test(grant.owner) || grant.database !== database) throw expired();
    sql += `IF NOT EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 0 AND name = N'${grant.ownerProperty}'
    AND CONVERT(varbinary(max), CONVERT(nvarchar(1000), value)) = CONVERT(varbinary(max), N'${grant.owner}'))
  OR NOT EXISTS (SELECT 1 FROM sys.database_principals p JOIN sys.sql_logins l ON l.sid = p.sid
    WHERE p.sid = 0x${grant.sid} AND p.name = N'${grant.login}' AND l.name COLLATE DATABASE_DEFAULT = p.name AND l.is_disabled = 0
    AND IS_SRVROLEMEMBER('sysadmin', l.name) = 0)
  THROW 51000, 'Grant changed', 1;
EXECUTE AS USER = N'${grant.login}' WITH NO REVERT;
`;
  }
  return sql;
}

const tables = `FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
WHERE t.is_ms_shipped = 0 AND t.is_external = 0 AND t.is_filetable = 0`;

// Resolve signed approval names in the target database, just as grantPreviewReads does.
// A case-sensitive catalog must never match a differently cased object.
function approvedTables(grant?: Grant): string {
  if (!grant) return '';
  if (!grant.tables.length || grant.tables.length > 16) throw expired();
  const ids = grant.tables.map(name => {
    if (!/^dbo\.[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw expired();
    return `OBJECT_ID(N'[dbo].[${name.slice(4)}]', N'U')`;
  });
  return ` AND t.object_id IN (${ids.join(', ')})`;
}

// No query text, schema name, table name or column name is interpolated from the request.
// Resolve quoted identifiers from the current database only. Skip executable expressions
// and unsupported types. Limit the size before serializing results.
function sample(table: SqlWebTable, limit: number, grant?: Grant) {
  if (!Number.isSafeInteger(table.id) || !webReadLimits.some(n => n === limit)) throw invalid();
  const binary = (value: string) => '0x' + Buffer.from(value, 'utf16le').toString('hex');
  return `DECLARE @table nvarchar(517), @cols nvarchar(max), @names nvarchar(max), @rows nvarchar(max);
SELECT @table = QUOTENAME(s.name) + N'.' + QUOTENAME(t.name)
${tables}${approvedTables(grant)} AND t.object_id = ${table.id}
  AND CONVERT(varbinary(256), s.name) = ${binary(table.schema)}
  AND CONVERT(varbinary(256), t.name) = ${binary(table.name)};
IF @table IS NULL THROW 51000, 'Table changed', 1;
DECLARE @columns TABLE (id int, name sysname);
INSERT @columns SELECT TOP (50) column_id, name FROM sys.columns
  WHERE object_id = ${table.id} AND is_computed = 0 AND is_hidden = 0 AND encryption_type IS NULL
    AND system_type_id IN (36,40,41,42,43,48,52,56,58,59,60,61,62,104,106,108,122,127,167,175,231,239)
  ORDER BY column_id;
SELECT @names = (SELECT id, name FROM @columns ORDER BY id FOR JSON PATH);
SELECT @cols = STRING_AGG(CONVERT(nvarchar(max),
    N'CONVERT(nvarchar(256), ' + QUOTENAME(name) + N', 126) AS ' + QUOTENAME(CONVERT(varchar(12), id))), N',')
    WITHIN GROUP (ORDER BY id) FROM @columns;
IF @cols IS NULL THROW 51000, 'No supported columns', 1;
DECLARE @query nvarchar(max) = N'SET @rows = (SELECT TOP (@n) ' + @cols + N' FROM ' + @table + N' FOR JSON PATH, INCLUDE_NULL_VALUES)';
EXEC sys.sp_executesql @query, N'@n int, @rows nvarchar(max) OUTPUT', @n = ${limit}, @rows = @rows OUTPUT;
SET @result = (SELECT JSON_QUERY(@names) AS columns, JSON_QUERY(COALESCE(@rows, N'[]')) AS rows FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);`;
}

/** Extra redaction for samples delivered to an agent. Browser access keeps its own response contract. */
export function maskedTaskSample(result: SqlWebRows, limit: number): SqlWebRows {
  const personal = /phone|mobile|e[_-]?mail|address|passport|id[_-]?card|real[_-]?name|身份证|姓名|住址|地址|手机|电话|邮箱/i;
  const hidden = result.columns.map(name => isSensitiveKey(name) || personal.test(name));
  const rows = result.rows.slice(0, limit).map(row => row.map((value, i) => {
    if (value == null) return null;
    if (hidden[i] || looksLikeSecretBearingValue(value)) return '***';
    return maskSecrets(value);
  }));
  return { columns: result.columns.map(name => maskSecrets(name)), rows };
}

type Access = SqlWebAccess & {
  scope: string;
  containerId: string;
  guid: string;
  grant?: Grant;
  timer: NodeJS.Timeout;
};
export class SqlServerWebReads {
  private readonly sessions = new Map<string, Access>();

  async catalog(target: WebReadTarget) {
    if (target.grants) {
      const databases = target.grants.filter(g => g.resource === target.containerId && g.expiresAt > Date.now()).map(g => g.database);
      if (!databases.length) throw expired();
      return { databases: [...new Set(databases)] };
    }
    const items = await run(target, `DECLARE @result nvarchar(max);
      SET @result = COALESCE((SELECT name FROM sys.databases
      WHERE database_id > 4 AND state = 0 AND source_database_id IS NULL ORDER BY name FOR JSON PATH), N'[]');`);
    if (!Array.isArray(items)) throw unavailable();
    const databases = items.flatMap(d => {
      try { return [safeDatabase(d.name)]; } catch { return []; }
    });
    return { databases, omitted: items.length - databases.length };
  }

  async open(target: WebReadTarget, database: string, minutes: number): Promise<SqlWebAccess> {
    const name = safeDatabase(database);
    if (!webReadMinutes.some(n => n === minutes)) throw invalid();
    const grant = target.grants?.find(g => g.database === name && g.resource === target.containerId);
    if (grant && grant.expiresAt <= Date.now()) throw expired();
    if (target.grants && !grant) throw new WebReadError(403, '此分支没有该库的只读授权。');
    const result = await run(target, readGuard(name, grant) + `SET @result = (SELECT @db AS guid, JSON_QUERY(COALESCE((
      SELECT t.object_id AS id, s.name AS [schema], t.name AS name ${tables}${approvedTables(grant)}
      ORDER BY s.name, t.name FOR JSON PATH), N'[]')) AS tables FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);`);
    if (!guid.test(result?.guid) || !Array.isArray(result.tables)) throw unavailable();
    const allowed = result.tables.filter((t: SqlWebTable) => Number.isSafeInteger(t.id)
      && typeof t.schema === 'string' && typeof t.name === 'string');
    const now = Date.now();
    if (this.sessions.size >= 512) throw new WebReadError(429, '当前只读访问较多，请稍后重试。');
    const expiresAt = Math.min(now + minutes * 60_000, grant?.expiresAt ?? Infinity);
    if (expiresAt <= now) throw expired();
    const access: SqlWebAccess = { id: randomUUID(), database: name, expiresAt, tables: allowed };
    const timer = setTimeout(() => this.sessions.delete(access.id), expiresAt - now);
    timer.unref();
    this.sessions.set(access.id, { ...access, scope: target.scope, containerId: target.containerId, guid: result.guid, grant, timer });
    return access;
  }

  close(scope: string, id: string) {
    const current = this.sessions.get(id);
    if (current?.scope === scope) {
      clearTimeout(current.timer);
      this.sessions.delete(id);
    }
    return { ended: true };
  }

  async read(target: WebReadTarget, id: string, tableId: number, limit: number): Promise<SqlWebRows> {
    const current = this.sessions.get(id);
    if (!current || current.scope !== target.scope || current.containerId !== target.containerId
        || (current.grant ? !target.grants?.some(g => isDeepStrictEqual(g, current.grant)) : target.grants !== null)) throw expired();
    const check = () => {
      if (this.sessions.get(id) !== current || Date.now() >= current.expiresAt) throw expired();
      target.check();
    };
    check();
    const table = current.tables.find(t => t.id === tableId);
    if (!table) throw invalid();
    const result = await run(target, readGuard(current.database, current.grant, current.guid) + sample(table, limit, current.grant), check);
    if (!Array.isArray(result?.columns) || !Array.isArray(result.rows)) throw unavailable();
    const cols: { name: string; id: number }[] = result.columns;
    return { columns: cols.map(c => c.name), rows: result.rows.map((row: Record<number, string | null>) => cols.map(c => row[c.id])) };
  }
}
