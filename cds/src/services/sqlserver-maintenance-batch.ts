import type { IShellExecutor } from '../types.js';
import { DatabaseApprovalError } from './operator-receipt.js';
import { batch, verify, type Plan, type PreparedDatabase } from './sqlserver-preview-batch.js';
import { schemaProof, type Schema } from './sqlserver-upgrade-batch.js';

const drift = () => new DatabaseApprovalError('sqlserver_upgrade_drift');
const unsafe = () => new DatabaseApprovalError('sqlserver_review_required');
const word = /^[A-Za-z0-9_]{1,128}$/;

// Read only explicitly requested metadata. Do not return arbitrary default
// expressions, query business rows, or evaluate defaults supplied by a project.
export async function inspectPreviewColumns(shell: IShellExecutor, p: Plan, db: PreparedDatabase,
  guard: () => void, schema: Schema, columns: string[]) {
  if (!columns.length || columns.length > 16 || new Set(columns).size !== columns.length) throw drift();
  const requested = columns.map((name, i) => {
    const parts = name.split('.');
    if (parts.length !== 3 || parts[0] !== 'dbo' || !parts.every(v => word.test(v))
        || !schema.tables['dbo.' + parts[1]]?.includes(parts[2])) throw drift();
    return `(${i}, N'${parts[1]}', N'${parts[2]}')`;
  });
  const rows = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
SELECT CONCAT('CDS_COLLATION:', CONVERT(nvarchar(128),DATABASEPROPERTYEX(DB_NAME(),'Collation')));
SELECT CONCAT('CDS_COLUMN:', x.i, ':', TYPE_NAME(c.system_type_id), ':', c.max_length, ':', c.collation_name,
  ':', CONVERT(int,COLLATIONPROPERTY(c.collation_name, 'CodePage')), ':',
  CASE WHEN c.default_object_id=0 THEN '-' WHEN DATALENGTH(d.definition)<=512
    THEN CONVERT(varchar(1024),CONVERT(varbinary(512),d.definition),2) ELSE 'other' END)
FROM (VALUES ${requested.join(',\n')}) x(i,tbl,col)
JOIN sys.tables t ON t.name=x.tbl AND t.schema_id=SCHEMA_ID('dbo')
JOIN sys.columns c ON t.object_id=c.object_id AND c.name=x.col
LEFT JOIN sys.default_constraints d ON d.object_id=c.default_object_id
ORDER BY x.i;
SELECT 'CDS_COLUMNS_OK';`, guard);
  guard();
  const databaseCollation = rows.find(r => r.startsWith('CDS_COLLATION:'))?.split(':')[1];
  const facts = rows.filter(r => r.startsWith('CDS_COLUMN:'));
  if (!databaseCollation || !word.test(databaseCollation) || facts.length !== columns.length || !rows.includes('CDS_COLUMNS_OK')) throw drift();
  return { databaseCollation, columns: facts.map((row, index) => {
    const [, i, type, length, collation, page, encoded, ...extra] = row.split(':');
    if (i !== String(index) || !word.test(type) || !/^-?\d{1,5}$/.test(length) || extra.length
        || (collation && !word.test(collation)) || !/^\d{0,5}$/.test(page)
        || !/^(?:-|other|(?:[A-F0-9]{4}){1,256})$/i.test(encoded)) throw drift();
    const definition = Buffer.from(encoded, 'hex').toString('utf16le');
    const literal = /^\s*\(*\s*N?'([一-鿿，。！？、? …]{0,128})'\s*\)*\s*$/i.exec(definition)?.[1];
    const unicode = ['nchar', 'nvarchar', 'ntext'].includes(type);
    const nonUnicode = ['char', 'varchar', 'text'].includes(type);
    // This is an encoding diagnostic only. Constraints, length and client
    // parameter types still need checking in the application's transaction.
    const encoding = unicode ? 'unicode' : nonUnicode && page === '65001' ? 'utf8'
      : nonUnicode && page === '936' ? 'gbk' : nonUnicode && page === '1252' ? 'western' : 'unknown';
    return { name: columns[index], type, maxBytes: Number(length), collation: collation || null,
      codePage: page ? Number(page) : null, encoding,
      defaultKind: encoded === '-' ? 'none' : literal === undefined ? 'undisclosed'
        : literal.includes('?') ? 'question-mark' : 'text', ...(literal !== undefined && { defaultText: literal }) };
  }) };
}

// The original backup is named by the signed controller record, never by a
// path in a request. VERIFYONLY checks the medium without restoring anything.
export async function verifyFailedUpgrade(shell: IShellExecutor, p: Plan, db: PreparedDatabase,
  backupId: string, guard: () => void) {
  if (!/^[0-9a-f]{32}$/.test(backupId)) throw unsafe();
  const rows = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
DECLARE @file nvarchar(4000) = CONVERT(nvarchar(3000), SERVERPROPERTY('InstanceDefaultDataPath')) + N'cds-upgrade-${backupId}.bak';
IF NOT EXISTS (SELECT 1 FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily f ON f.media_set_id=b.media_set_id
  WHERE b.database_name=DB_NAME() AND b.database_guid='${db.guid}' AND b.type='D'
    AND b.position=1 AND b.is_copy_only=1 AND b.has_backup_checksums=1 AND b.is_damaged=0 AND f.physical_device_name=@file)
  THROW 51000, 'Unverified backup', 1;
RESTORE VERIFYONLY FROM DISK=@file WITH FILE=1, CHECKSUM, STOP_ON_ERROR;
${verify(p, db)}
${checkIdle(db)}
${assertBusinessReads(p, p.readTables)}
SELECT 'CDS_RECOVERY_VERIFIED';`, guard).catch(() => { throw unsafe(); });
  guard();
  if (!rows.includes('CDS_RECOVERY_VERIFIED')) throw unsafe();
}

export function checkIdle(db: PreparedDatabase) {
  return `IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE is_user_process=1 AND session_id<>@@SPID
  AND (security_id=0x${db.migrationSid} OR original_security_id=0x${db.migrationSid}))
  OR EXISTS (SELECT 1 FROM sys.dm_tran_database_transactions dt
    JOIN sys.dm_tran_active_transactions a ON a.transaction_id=dt.transaction_id
    WHERE dt.database_id=DB_ID() AND a.transaction_type IN (1,4) AND dt.database_transaction_state NOT IN (10,11,12)
    AND NOT EXISTS (SELECT 1 FROM sys.dm_tran_session_transactions s WHERE s.transaction_id=dt.transaction_id AND s.session_id=@@SPID))
  THROW 51000, 'Active migration or transaction', 1;`;
}

// Re-check the exact old direct grants inside the transaction. No inherited
// privileges, grant options, column permissions or wildcard expansion.
export function assertBusinessReads(p: Plan, tables: string[]) {
  const objects = tables.map(t => `OBJECT_ID(N'[dbo].[${t.slice(4)}]',N'U')`).join(',');
  return `IF EXISTS (SELECT 1 FROM sys.database_role_members WHERE member_principal_id=USER_ID(N'${p.login}'))
  OR EXISTS (SELECT 1 FROM sys.server_role_members WHERE member_principal_id=SUSER_ID(N'${p.login}'))
  OR EXISTS (SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id=USER_ID(N'${p.login}')
    AND NOT ((class=0 AND type='CO' AND state='G') OR (class=1 AND minor_id=0 AND type='SL' AND state='G' AND major_id IN (${objects}))))
  OR (SELECT COUNT(*) FROM sys.database_permissions WHERE grantee_principal_id=USER_ID(N'${p.login}')
    AND class=1 AND minor_id=0 AND type='SL' AND state='G' AND major_id IN (${objects}))<>${tables.length}
  THROW 51000, 'Read permissions changed', 1;`;
}

export async function extendBusinessReads(shell: IShellExecutor, p: Plan, db: PreparedDatabase,
  current: Schema, additions: string[], guard: () => void) {
  if (!additions.length || additions.some(t => !Object.hasOwn(current.tables, t) || p.readTables.includes(t))) throw drift();
  const proof = schemaProof(current);
  const rows = await batch(shell, p.containerId, `USE [${p.database}];
BEGIN TRANSACTION;
${verify(p, db)}
${checkIdle(db)}
${proof.validate}
${assertBusinessReads(p, p.readTables)}
${additions.map(t => `GRANT SELECT ON OBJECT::[dbo].[${t.slice(4)}] TO [${p.login}];`).join('\n')}
${assertBusinessReads(p, [...p.readTables, ...additions])}
COMMIT TRANSACTION;
SELECT 'CDS_BUSINESS_READS_OK';`, guard, true);
  if (!rows.includes('CDS_BUSINESS_READS_OK')) throw new DatabaseApprovalError('sqlserver_maintenance_unknown');
}
