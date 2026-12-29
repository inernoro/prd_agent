import { SqlServerWebReads } from '../../src/services/sqlserver-web-read.js';
import { spawnSync } from 'node:child_process';
import { backupPreview, inspectPreviewSchema, pendingMigrations, rotateMigrationLogin, schemaProof } from '../../src/services/sqlserver-upgrade-batch.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { IShellExecutor } from '../../src/types.js';
import { checkEmptyDatabase, grantPreviewReads, prepareDatabase, previewArgs, verifyPreviewDatabase } from '../../src/services/sqlserver-preview-batch.js';

// Explicit opt-in. Only a disposable Developer instance, no ports or host mounts.
it.runIf(process.env.CDS_TEST_SQLSERVER_PREVIEW === '1')('真实 SQL Server 创建、空库接入、迁移与对象授权', async () => {
  const secret = () => 'Te9!' + randomBytes(20).toString('hex');
  const admin = secret();
  const docker = (args: string[], input = '', env: Record<string, string> = {}) => {
    const result = spawnSync('docker', args, { encoding: 'utf8', input, timeout: 90_000, env: { ...process.env, ...env } });
    return { stdout: result.stdout || '', stderr: result.stderr || '', exitCode: result.status ?? 1 };
  };
  const instance = docker(['run', '-d', '--rm', '--network', 'none', '--name', 'cds-preview-test-' + randomBytes(6).toString('hex'),
    '-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_PID=Developer', '-e', 'MSSQL_SA_PASSWORD', 'mcr.microsoft.com/mssql/server:2022-latest'],
    '', { MSSQL_SA_PASSWORD: admin });
  const id = instance.stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('未能启动临时 SQL Server');
  const sql = (user: string, password: string, db: string, query: string) =>
    docker(['exec', '-i', '-e', 'SQLCMDPASSWORD', id, '/opt/mssql-tools18/bin/sqlcmd',
      '-S', 'tcp:127.0.0.1,1433', '-U', user, '-d', db, '-b', '-C', '-x', '-l', '2'], query + '\nGO\n', { SQLCMDPASSWORD: password });
  const shell: IShellExecutor = { async exec(command, options) {
    if (command !== `docker exec -i ${id} /bin/sh -s`) throw new Error('Unexpected target');
    options?.beforeStart?.();
    const result = docker(['exec', '-i', id, '/bin/sh', '-s'], String(options?.stdin));
    if (result.exitCode !== 0) {
      // Only numbers. sqlcmd errors can echo passwords.
      console.info('SQL Server', result.exitCode, (result.stdout + result.stderr).match(/Msg \d+|Line \d+/g));
    }
    return result;
  } };
  const guard = () => {};
  try {
    let ready = false;
    for (let i = 0; i < 45; i++) {
      if (sql('sa', admin, 'master', 'SELECT 1').exitCode === 0) { ready = true; break; }
      await pause(1000);
    }
    expect(ready).toBe(true);
    for (const mode of ['create', 'existing'] as const) {
      const database = 'testing_' + mode, login = 'reader_' + mode, migrationLogin = 'migrator_' + mode;
      const business = secret() + "'$(user)", migration = secret();
      const args = previewArgs({ projectId: 'sample', branchId: 'test', profileId: 'api', resourceId: 'infra:sql',
        configResourceId: 'infra:config', redisResourceId: 'infra:redis', database, login, mode,
        ownerProperty: 'SamplePreviewOwner', readTables: [mode === 'create' ? 'dbo.activity' : 'dbo.Activity', 'dbo.Extend'] });
      const p = { ...args, migrationLogin, containerId: id };
      if (mode === 'existing') expect(sql('sa', admin, 'master', `CREATE DATABASE [${database}] COLLATE Latin1_General_100_CS_AS`).exitCode).toBe(0);
      const approved = await checkEmptyDatabase(shell, p, guard);
      const db = await prepareDatabase(shell, p, approved, guard, business, migration);
      await verifyPreviewDatabase(shell, p, db, guard);
      const migrate = (query: string) => sql(migrationLogin, migration, database, query);
      const read = (query: string) => sql(login, business, database, query);
      expect(migrate(`IF IS_SRVROLEMEMBER('sysadmin') <> 0 OR IS_MEMBER('db_owner') <> 0 THROW 50000, 'Role', 1;
IF NOT EXISTS(SELECT 1 FROM sys.extended_properties WHERE class=0 AND name=N'SamplePreviewOwner') THROW 50000, 'Owner', 1;
CREATE TABLE dbo.__EFMigrationsHistory (MigrationId nvarchar(150) NOT NULL PRIMARY KEY);
CREATE TABLE dbo.Activity (Id int NOT NULL PRIMARY KEY);
CREATE TABLE dbo.Extend (Id int NOT NULL REFERENCES dbo.Activity(Id));
CREATE TABLE dbo.Unrelated (Id int);
CREATE TABLE dbo.[Test Table] ([tag.name] nvarchar(800), [missing] int, [computed] AS 42);
INSERT dbo.[Test Table] VALUES (REPLICATE(NCHAR(27963), 500), NULL);
CREATE INDEX IX_Extend_Id ON dbo.Extend (Id);
EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'test', @level0type=N'SCHEMA', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Activity', @level2type=N'COLUMN', @level2name=N'Id';
INSERT dbo.Activity VALUES (1);
INSERT dbo.Extend VALUES (1);
INSERT dbo.__EFMigrationsHistory VALUES ('Initial');`).exitCode).toBe(0);
      expect(read('SELECT * FROM dbo.Activity').exitCode).not.toBe(0);
      await grantPreviewReads(shell, p, db, guard);
      expect(read('SELECT * FROM dbo.Activity; SELECT * FROM dbo.Extend').exitCode).toBe(0);
      const web = new SqlServerWebReads();
      const root = { shell, containerId: id, scope: 'admin', check: guard, grants: null };
      expect((await web.catalog(root)).databases).toContain(database);
      const access = await web.open(root, database, 15);
      expect(access.tables.map(t => t.name)).toContain('Unrelated');
      const branch = { ...root, scope: 'project', grants: [{ database, guid: db.guid, resource: id,
        ownerProperty: args.ownerProperty, owner: 'sample|test|infra:sql', login, sid: db.businessSid,
        tables: args.readTables, expiresAt: Date.now() + 5 * 60_000 }] };
      const limited = await web.open(branch, database, 5);
      expect(limited.tables.map(t => t.name)).toEqual(['Activity', 'Extend']);
      if (mode === 'existing') {
        const mismatch = { ...branch, grants: [{ ...branch.grants[0], tables: ['dbo.activity'] }] };
        expect((await web.open(mismatch, database, 5)).tables).toEqual([]);
      }
      await expect(web.read(branch, limited.id, limited.tables[0].id, 10))
        .resolves.toEqual({ columns: ['Id'], rows: [['1']] });
      const unrelated = access.tables.find(t => t.name === 'Unrelated')!;
      await expect(web.read(branch, limited.id, unrelated.id, 10)).rejects.toMatchObject({ status: 400 });
      await expect(web.read(root, access.id, unrelated.id, 10)).resolves.toEqual({ columns: ['Id'], rows: [] });
      const unicode = access.tables.find(t => t.name === 'Test Table')!;
      expect(await web.read(root, access.id, unicode.id, 10)).toEqual({ columns: ['tag.name', 'missing'], rows: [['活'.repeat(256), null]] });
      web.close(root.scope, access.id);
      await expect(web.read(root, access.id, unrelated.id, 10)).rejects.toMatchObject({ status: 410 });
      for (const denied of ['INSERT dbo.Activity VALUES (2)', 'SELECT * FROM dbo.Unrelated',
        'SELECT * FROM dbo.__EFMigrationsHistory', 'CREATE TABLE dbo.Bad (Id int)']) expect(read(denied).exitCode).not.toBe(0);
      await expect(checkEmptyDatabase(shell, { ...p, mode: 'existing', login: 'other', migrationLogin: 'other_m' }, guard))
        .rejects.toMatchObject({ code: 'sqlserver_preview_conflict' });
    }

    // Two existing tables, 11 normal additions, 11 physical partitions and
    // one late column. This fixture only uses synthetic columns and rows.
    const a = previewArgs({ projectId: 'sample', branchId: 'feature', profileId: 'api', resourceId: 'infra:sql',
      configResourceId: 'infra:config', redisResourceId: 'infra:redis', database: 'upgrade_db', login: 'upgrade_ro',
      mode: 'create', ownerProperty: 'SampleOwner', readTables: ['dbo.Activity', 'dbo.Extend'] });
    const p = { ...a, containerId: id, migrationLogin: 'upgrade_ef' };
    const reader = secret(), initial = secret(), next = secret();
    const db = await prepareDatabase(shell, p, await checkEmptyDatabase(shell, p, guard), guard, reader, initial);
    const run = (pw: string, q: string) => sql(p.migrationLogin, pw, p.database, q);
    const read = (q: string) => sql(a.login, reader, a.database, q);
    const tables: Record<string, string[]> = {};
    function create(name: string, count: number) {
      const cols = Array.from({ length: count }, (_, i) => 'Col' + i);
      tables['dbo.' + name] = cols;
      return 'CREATE TABLE dbo.' + name + ' (' + cols.map(c => c + ' int NULL').join(',') + ');';
    }
    const history = ['20260101_InitialActivity', '20260102_ExpandActivityTables',
      '20260103_AddCodeRangePartitions', '20260104_AddSpecialCodeRangeImpBatch'];
    expect(run(initial, `CREATE TABLE dbo.__EFMigrationsHistory (MigrationId nvarchar(150) PRIMARY KEY);
      ${create('Activity', 65)} ${create('Extend', 60)}
      INSERT dbo.Activity(Col0) VALUES (718); INSERT dbo.__EFMigrationsHistory VALUES ('${history[0]}');`).exitCode).toBe(0);
    await grantPreviewReads(shell, p, db, guard);
    const before = await inspectPreviewSchema(shell, p, db, guard);
    expect(before).toEqual({ tables, history: [history[0]], readTables: a.readTables });
    const ordinary = Array.from({ length: 11 }, (_, i) => create('Prize' + i, i ? 21 : 23)).join('\n');
    const partitions = Array.from({ length: 11 }, (_, i) => {
      const name = 'CodeRange_' + (i === 10 ? 10000000 : i);
      const ddl = create(name, 16);
      tables['dbo.' + name].push('impBatch');
      return i === 10 ? ddl : ddl + ' ALTER TABLE dbo.' + name + ' ADD impBatch varchar(50);';
    }).join('\n');
    const desired = { history, tables };
    expect(pendingMigrations(before, desired)).toEqual(history.slice(1));
    const backupId = randomBytes(16).toString('hex');
    await backupPreview(shell, p, db, backupId, guard);
    await rotateMigrationLogin(shell, p, db, next, guard);
    expect(run(initial, 'SELECT 1').exitCode).not.toBe(0);
    const migrate = `IF NOT EXISTS (SELECT 1 FROM dbo.__EFMigrationsHistory WHERE MigrationId='${history[3]}')
      BEGIN
      ${ordinary}
      ${partitions}
      ALTER TABLE dbo.CodeRange_10000000 ADD impBatch varchar(50);
      INSERT dbo.__EFMigrationsHistory VALUES ('${history[1]}'), ('${history[2]}'), ('${history[3]}');
      END;`;
    expect(run(next, migrate).exitCode).toBe(0);
    const approved = { ...p, readTables: [...a.readTables, 'dbo.Prize0'] };
    await expect(grantPreviewReads(shell, approved, db, guard, schemaProof({ history,
      tables: { ...tables, 'dbo.Prize0': ['Missing'] } }))).rejects.toThrow();
    expect(read('SELECT * FROM dbo.Prize0').exitCode).not.toBe(0);
    await grantPreviewReads(shell, approved, db, guard, schemaProof(desired));
    expect(run(next, migrate).exitCode).toBe(0);
    const after = await inspectPreviewSchema(shell, p, db, guard);
    expect(after.history).toEqual(history);
    expect(pendingMigrations(after, desired)).toEqual([]);
    expect(Object.keys(after.tables)).toHaveLength(24);
    expect(Object.values(after.tables).flat()).toHaveLength(545);
    expect(after.readTables).toEqual(approved.readTables);
    expect(read('SELECT * FROM dbo.Prize0; SELECT Col0 FROM dbo.Activity').stdout).toContain('718');
    expect(read('SELECT * FROM dbo.Prize1').exitCode).not.toBe(0);
    expect(read('UPDATE dbo.Activity SET Col0=2').exitCode).not.toBe(0);
    await rotateMigrationLogin(shell, p, db, secret(), guard);
    expect(run(next, 'SELECT 1').exitCode).not.toBe(0);

    // Only in this disposable instance. Never restore over the migrated DB.
    expect(sql('sa', admin, 'master', `
      DECLARE @dir nvarchar(3000) = CONVERT(nvarchar(3000),SERVERPROPERTY('InstanceDefaultDataPath'));
      DECLARE @bak nvarchar(4000) = @dir + N'cds-upgrade-${backupId}.bak';
      DECLARE @data nvarchar(4000) = @dir + N'recovered.mdf', @log nvarchar(4000) = @dir + N'recovered_log.ldf';
      RESTORE DATABASE [recovered] FROM DISK = @bak WITH CHECKSUM,
        MOVE N'upgrade_db' TO @data, MOVE N'upgrade_db_log' TO @log;`).exitCode).toBe(0);
    expect(sql('sa', admin, 'recovered', `
      IF (SELECT COUNT(*) FROM dbo.__EFMigrationsHistory) <> 1
        OR NOT EXISTS (SELECT * FROM dbo.__EFMigrationsHistory WHERE MigrationId='${history[0]}')
        OR OBJECT_ID('dbo.Prize0') IS NOT NULL OR NOT EXISTS (SELECT * FROM dbo.Activity WHERE Col0 = 718)
        THROW 51000, 'Wrong recovery point', 1;`).exitCode).toBe(0);
  } finally {
    docker(['stop', '--time', '5', id]);
  }
}, 300_000);
