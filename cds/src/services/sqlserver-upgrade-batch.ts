import type { IShellExecutor } from '../types.js';
import { DatabaseApprovalError } from './operator-receipt.js';
import { batch, literal, verify, type Plan, type PreparedDatabase } from './sqlserver-preview-batch.js';

export interface Schema { history: string[]; tables: Record<string, string[]> }
const drift = () => new DatabaseApprovalError('sqlserver_upgrade_drift');
const name = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const validTable = (t: string) => t.startsWith('dbo.') && name.test(t.slice(4)) && t.toLowerCase() !== 'dbo.__efmigrationshistory';
const ordered = (items: string[]) => items.every((m, i) => typeof m === 'string' && /^[A-Za-z0-9_]{1,150}$/.test(m)
  && (!i || m > items[i - 1]));

export function schemaContract(history: unknown, tables: unknown): Schema {
  if (!Array.isArray(history) || !history.length || history.length > 256 || !ordered(history)
      || !tables || typeof tables !== 'object' || Array.isArray(tables)) throw drift();
  const entries = Object.entries(tables);
  if (!entries.length || entries.length > 256 || entries.some(([t, cols]) =>
    !validTable(t) || !Array.isArray(cols) || !cols.length || cols.length > 1024 ||
    cols.some(c => typeof c !== 'string' || !name.test(c)) || new Set(cols).size !== cols.length)) throw drift();
  if (entries.reduce((total, [, cols]) => total + (cols as string[]).length, 0) > 4096) throw drift();
  return { history, tables: Object.fromEntries(entries) };
}

// The migration account must still be the one bound at initialization.
// Only emit identifiers and direct object grants, never sample business data.
export async function inspectPreviewSchema(shell: IShellExecutor, p: Plan, db: PreparedDatabase, guard: () => void) {
  const lines = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.__EFMigrationsHistory', N'U')
  AND name = N'MigrationId' AND is_computed = 0 AND system_type_id IN (167,231))
  THROW 51000, 'Missing EF history', 1;
IF EXISTS (SELECT 1 FROM sys.tables WHERE is_ms_shipped=0 AND schema_id<>SCHEMA_ID('dbo'))
  THROW 51000, 'Unexpected schema', 1;
IF EXISTS (SELECT 1 FROM sys.tables t JOIN sys.columns c ON t.object_id=c.object_id
  WHERE t.is_ms_shipped=0 AND (t.name COLLATE Latin1_General_100_BIN2 LIKE N'%[^A-Za-z0-9_]%'
  OR c.name COLLATE Latin1_General_100_BIN2 LIKE N'%[^A-Za-z0-9_]%'))
  THROW 51000, 'Invalid schema identifier', 1;
IF EXISTS (SELECT 1 FROM dbo.__EFMigrationsHistory WHERE MigrationId IS NULL OR LEN(MigrationId)>150
  OR MigrationId COLLATE Latin1_General_100_BIN2 LIKE N'%[^A-Za-z0-9_]%')
  THROW 51000, 'Invalid history', 1;
SELECT TOP(257) N'CDS_M:' + MigrationId FROM dbo.__EFMigrationsHistory ORDER BY MigrationId COLLATE Latin1_General_100_BIN2;
SELECT TOP(4097) N'CDS_C:' + t.name + N':' + c.name
FROM sys.tables t JOIN sys.columns c ON c.object_id=t.object_id WHERE t.is_ms_shipped=0
  AND t.object_id<>OBJECT_ID(N'dbo.__EFMigrationsHistory') ORDER BY t.name,c.column_id;
SELECT N'CDS_R:' + t.name FROM sys.database_permissions g JOIN sys.tables t ON g.major_id=t.object_id
WHERE g.grantee_principal_id=USER_ID(N'${p.login}') AND g.class=1 AND g.minor_id=0 AND g.type='SL' AND g.state='G'
ORDER BY t.name;
SELECT 'CDS_SCHEMA_OK';`, guard).catch(error => {
    // The shared batch helper's default message describes empty databases.
    if (error instanceof DatabaseApprovalError && error.code === 'sqlserver_preview_conflict') throw drift();
    throw error;
  });
  guard();
  const history: string[] = [], tables: Schema['tables'] = {}, readTables: string[] = [];
  let count = 0;
  for (const line of lines) {
    if (line.startsWith('CDS_M:')) history.push(line.slice(6));
    if (line.startsWith('CDS_C:')) {
      const [, table, column, more] = line.split(':');
      if (!table || !column || more !== undefined || ++count > 4096) throw drift();
      (tables['dbo.' + table] ??= []).push(column);
    }
    if (line.startsWith('CDS_R:')) readTables.push('dbo.' + line.slice(6));
  }
  if (!lines.includes('CDS_SCHEMA_OK') || readTables.some(t => !validTable(t) || !tables[t])) throw drift();
  return { ...schemaContract(history, tables), readTables };
}

export function pendingMigrations(current: Schema, desired: Schema) {
  if (current.history.some((id, i) => desired.history[i] !== id)
      || Object.entries(current.tables).some(([t, cols]) => cols.some(c => !desired.tables[t]?.includes(c)))) throw drift();
  return desired.history.slice(current.history.length);
}

// Check the complete ordered EF set and the exact dbo table/column set in
// the same transaction as the grants. Names have already passed schemaContract.
export function schemaProof(expected: Schema) {
  const { tables, history } = schemaContract(expected.history, expected.tables);
  const columns = Object.entries(tables).flatMap(([t, cols]) => cols.map(c => t.slice(4) + '.' + c));
  const columnSet = `SELECT (t.name + N'.' + c.name) COLLATE Latin1_General_100_BIN2 FROM sys.tables t
JOIN sys.columns c ON c.object_id=t.object_id WHERE t.schema_id=SCHEMA_ID('dbo') AND t.is_ms_shipped=0
AND t.object_id<>OBJECT_ID(N'dbo.__EFMigrationsHistory')`;
  const applied = 'SELECT MigrationId COLLATE Latin1_General_100_BIN2 FROM dbo.__EFMigrationsHistory';
  const matches = (query: string, items: string[]) => {
    // Keep sqlcmd input lines short even for a baseline with hundreds of columns.
    const values = items.map(item => "(N'" + item + "')").join(',\n');
    const expected = `SELECT v.name COLLATE Latin1_General_100_BIN2 FROM (VALUES\n${values}) v(name)`;
    return `EXISTS (${query} EXCEPT ${expected}) OR EXISTS (${expected} EXCEPT ${query})`;
  };
  return {
    ready: `EXISTS (SELECT 1 FROM dbo.__EFMigrationsHistory WHERE MigrationId=N'${history.at(-1)}')`,
    validate: `IF (SELECT COUNT_BIG(*) FROM dbo.__EFMigrationsHistory) <> ${history.length}
  OR EXISTS (SELECT 1 FROM sys.tables WHERE is_ms_shipped=0 AND schema_id<>SCHEMA_ID('dbo'))
  OR ${matches(applied, history)} OR ${matches(columnSet, columns)}
  THROW 51000, 'Migration result differs', 1;`,
  };
}

// Use a unique copy-only backup in the instance data directory. No caller
// path, overwrite, restore or cleanup operation is accepted.
export async function backupPreview(shell: IShellExecutor, p: Plan, db: PreparedDatabase, id: string, guard: () => void) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw drift();
  try {
    const lines = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
DECLARE @file nvarchar(4000) = CONVERT(nvarchar(3000), SERVERPROPERTY('InstanceDefaultDataPath')) + N'cds-upgrade-${id}.bak';
BACKUP DATABASE [${p.database}] TO DISK = @file WITH COPY_ONLY, CHECKSUM, STOP_ON_ERROR;
RESTORE VERIFYONLY FROM DISK = @file WITH CHECKSUM, STOP_ON_ERROR;
${verify(p, db)}
SELECT 'CDS_BACKUP_VERIFIED';`, guard, true);
    if (!lines.includes('CDS_BACKUP_VERIFIED')) throw drift();
  } catch {
    throw new DatabaseApprovalError('sqlserver_upgrade_backup');
  }
}

export async function rotateMigrationLogin(shell: IShellExecutor, p: Plan, db: PreparedDatabase, password: string, guard: () => void) {
  const lines = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
ALTER LOGIN [${p.migrationLogin}] WITH PASSWORD = ${literal(password)};
SELECT 'CDS_ROTATED';`, guard, true);
  if (!lines.includes('CDS_ROTATED')) throw new DatabaseApprovalError('sqlserver_upgrade_unknown');
}
