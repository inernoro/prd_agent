import { randomBytes } from 'node:crypto';
import type { IShellExecutor } from '../types.js';
import { OperationExecutionError } from './isolated-shell-executor.js';
import { DatabaseApprovalError } from './operator-receipt.js';
import { authorizeRegistryImage, pullRegistryImage, registryStore } from './registry-access.js';
import { CNB_HOST, normalizeCnbRepository } from './registry-credentials.js';
import { sqlServerClient } from './sqlserver-database-approval.js';
import { batch, literal, verify, type Plan, type PreparedDatabase } from './sqlserver-preview-batch.js';
import { schemaProof, type Schema } from './sqlserver-upgrade-batch.js';
import { checkIdle } from './sqlserver-maintenance-batch.js';

const unavailable = () => new DatabaseApprovalError('sqlserver_examples_unavailable');
const unknown = () => new DatabaseApprovalError('sqlserver_maintenance_unknown');
type Guard = () => void;
const tag = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*:sha-[a-f0-9]{40}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const entry = /^[A-Za-z][A-Za-z0-9_.]{0,100}\.PreviewData\.dll$/;

// Only the app's sibling image, pinned before and after approval.
// The project packages the synthetic partition map with the independent tool.
// No caller-supplied image, environment, mounts, flags or script.
export async function prepareExampleTool(shell: IShellExecutor, image: string, sha: string,
  tables: string[], rows: unknown, guard: Guard, build: unknown = null) {
  if (!tag.test(image) || !image.endsWith(':sha-' + sha) || !/^[a-f0-9]{40}$/.test(sha)
      || typeof rows !== 'number' || !Number.isSafeInteger(rows) || rows < 1 || rows > 1000) throw unavailable();
  const ref = image.replace(/:sha-[a-f0-9]{40}$/, ':preview-data-' + sha);
  if (CNB_HOST.test(image)) {
    // CNB produces a manifest digest in CI. Do not fetch layers before the
    // administrator sees this exact digest, entry point and table set.
    const expected = build as { digest?: unknown; dll?: unknown } | null;
    if (!normalizeCnbRepository(ref) || !expected || Object.keys(expected).length !== 2
        || typeof expected.digest !== 'string' || !imageId.test(expected.digest)
        || typeof expected.dll !== 'string' || !entry.test(expected.dll)) throw unavailable();
    return { id: expected.digest, ref, dll: expected.dll, tables, rows, registry: true };
  }
  if (build !== null) throw unavailable();
  return { ...await inspectTool(shell, ref, sha, guard), ref, tables, rows, registry: false };
}

async function inspectTool(shell: IShellExecutor, ref: string, sha: string, guard: Guard, digest?: string) {
  const fields = '[{{json .Id}},{{json .Config.Entrypoint}},{{json (index .Config.Labels "org.opencontainers.image.revision")}},{{json .Config.Volumes}},{{json .RepoDigests}}]';
  guard();
  try {
    const result = await shell.exec(`docker image inspect --format '${fields}' '${ref}'`,
      { timeout: 5000, executionLane: 'observation', beforeStart: guard });
    const [id, command, revision, volumes, digests] = JSON.parse(result.stdout);
    if (result.exitCode || typeof id !== 'string' || !imageId.test(id) || revision !== sha || volumes
        || !Array.isArray(command) || command.length !== 2 || command[0] !== 'dotnet'
        || typeof command[1] !== 'string' || !entry.test(command[1])) throw unavailable();
    guard();
    if (digest && (!Array.isArray(digests) || !digests.includes(normalizeCnbRepository(ref) + '@' + digest))) throw unavailable();
    return { id, dll: command[1] as string };
  } catch { throw unavailable(); }
}

type Tool = Awaited<ReturnType<typeof prepareExampleTool>>;

// Use the same project-scoped CNB client as deployment. No fallback to
// another tag, host credentials, or a cached layer on denial. Resolve the
// content ID *before* recording an attempt or issuing any database login.
export async function resolveExampleBuild(shell: IShellExecutor, tool: Tool, repoRoot: string,
  projectId: string, sha: string, guard: Guard): Promise<Tool> {
  if (!tool.registry) return tool;
  if (!normalizeCnbRepository(tool.ref) || !tool.ref.endsWith(':preview-data-' + sha)) throw unavailable();
  try {
    guard();
    const store = registryStore(repoRoot);
    const auth = await authorizeRegistryImage(shell, store, projectId, tool.ref, { beforeStart: guard });
    guard();
    const result = await pullRegistryImage(shell, tool.ref, auth ?? null, { store, projectId },
      { timeout: 90_000, beforeStart: guard });
    guard();
    if (result.exitCode || store.resolve(projectId, tool.ref)?.version !== auth?.version) throw unavailable();
    const actual = await inspectTool(shell, tool.ref, sha, guard, tool.id);
    if (actual.dll !== tool.dll) throw unavailable();
    return { ...tool, ...actual, registry: false };
  } catch { throw unavailable(); }
}

function identity(attempt: string) {
  if (!/^[a-f0-9]{32}$/.test(attempt)) throw unavailable();
  return 'cds_example_' + attempt;
}

// Always act on our exact random login/SID. Never drop an account that was
// replaced or a principal bound to another database. Disable before revoking.
function revoke(p: Plan, db: PreparedDatabase, attempt: string) {
  const login = identity(attempt);
  return `USE [${p.database}];
IF EXISTS (SELECT 1 FROM sys.sql_logins WHERE name=N'${login}' AND sid=0x${attempt})
  ALTER LOGIN [${login}] DISABLE;
${verify(p, db)}
-- DISABLE closes admission, not existing sessions. Only drain sessions
-- originally opened by this random login, never impersonating/admin sessions.
DECLARE @sessions TABLE (id int PRIMARY KEY, connected datetime);
DECLARE @transactions TABLE (id bigint PRIMARY KEY);
IF EXISTS (SELECT 1 FROM sys.sql_logins WHERE name=N'${login}' AND sid=0x${attempt} AND is_disabled=1)
  INSERT INTO @sessions SELECT session_id,login_time FROM sys.dm_exec_sessions
    WHERE is_user_process=1 AND session_id<>@@SPID AND original_login_name=N'${login}' AND original_security_id=0x${attempt};
INSERT INTO @transactions SELECT DISTINCT t.transaction_id
  FROM sys.dm_tran_session_transactions t JOIN @sessions s ON t.session_id=s.id
  JOIN sys.dm_exec_sessions e ON e.session_id=s.id AND e.login_time=s.connected
  WHERE e.original_security_id=0x${attempt};
DECLARE @id int, @time datetime, @stop nvarchar(32);
WHILE EXISTS (SELECT 1 FROM @sessions)
BEGIN
  SELECT TOP (1) @id=id, @time=connected FROM @sessions;
  DELETE FROM @sessions WHERE id=@id;
  SET @stop=N'KILL '+CONVERT(nvarchar(11),@id);
  IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE session_id=@id AND login_time=@time
      AND original_login_name=N'${login}' AND original_security_id=0x${attempt} AND is_user_process=1 AND session_id<>@@SPID)
  BEGIN TRY
    EXEC(@stop);
  END TRY
  BEGIN CATCH
    IF ERROR_NUMBER()<>6106 THROW;
  END CATCH;
END;
DECLARE @waits int=0;
WHILE EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE original_security_id=0x${attempt} OR security_id=0x${attempt})
   OR EXISTS (SELECT 1 FROM sys.dm_tran_active_transactions a JOIN @transactions t ON t.id=a.transaction_id)
BEGIN
  IF @waits>=40 THROW 51000, 'Temporary session or rollback still active', 1;
  WAITFOR DELAY '00:00:00.250';
  SET @waits+=1;
END;
IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name=N'${login}' AND sid=0x${attempt})
  DROP USER [${login}];
IF EXISTS (SELECT 1 FROM sys.sql_logins WHERE name=N'${login}' AND sid=0x${attempt})
  DROP LOGIN [${login}];
IF EXISTS (SELECT 1 FROM sys.server_principals WHERE name=N'${login}' OR sid=0x${attempt})
  OR EXISTS (SELECT 1 FROM sys.database_principals WHERE name=N'${login}' OR sid=0x${attempt})
  OR EXISTS (SELECT 1 FROM sys.dm_exec_sessions WHERE original_security_id=0x${attempt} OR security_id=0x${attempt})
  THROW 51000, 'Temporary account not retired', 1;
SELECT 'CDS_EXAMPLE_REVOKED';`;
}

// A second cleanup runs inside the managed database container, independent
// of the CDS process. A missing final receipt still blocks further imports.
async function armCleanup(shell: IShellExecutor, p: Plan, db: PreparedDatabase, attempt: string, guard: Guard) {
  const result = await sqlServerClient(shell, p.containerId, guard, `
export client
command -v nohup >/dev/null
nohup /bin/sh -s <<'CDS_TIMER' >/dev/null 2>&1 &
sleep 150
"$client" -S tcp:127.0.0.1,1433 -d master -U sa -C -b -x -l 5 -t 30 <<'CDS_RETIRE'
SET NOCOUNT ON;
SET XACT_ABORT ON;
${revoke(p, db, attempt)}
GO
CDS_RETIRE
CDS_TIMER
kill -0 $!
echo CDS_EXAMPLE_TIMER
`, 5000, 'sqlserver_examples_timer');
  if (result.exitCode || !result.stdout.split(/\r?\n/).includes('CDS_EXAMPLE_TIMER')) throw new DatabaseApprovalError('sqlserver_examples_timer');
}

export async function retireExampleLogin(shell: IShellExecutor, p: Plan, db: PreparedDatabase, attempt: string, guard: Guard) {
  const lines = await batch(shell, p.containerId, revoke(p, db, attempt), guard, true);
  if (!lines.includes('CDS_EXAMPLE_REVOKED')) throw unknown();
}

async function rowTotal(shell: IShellExecutor, p: Plan, db: PreparedDatabase, tool: Tool, guard: Guard) {
  const rows = await batch(shell, p.containerId, `USE [${p.database}];
${verify(p, db)}
SELECT CONCAT('CDS_EXAMPLE_COUNT:', ${tool.tables.map(t => `(SELECT COUNT_BIG(*) FROM [dbo].[${t.slice(4)}])`).join(' +\n')});`, guard);
  const count = rows.find(row => /^CDS_EXAMPLE_COUNT:\d+$/.test(row))?.split(':')[1];
  if (!count || !Number.isSafeInteger(Number(count))) throw unknown();
  return Number(count);
}

export async function runExampleTool(shell: IShellExecutor, p: Plan, db: PreparedDatabase,
  schema: Schema, tool: Tool, attempt: string, guard: Guard, recordAttempt: () => void) {
  const login = identity(attempt);
  const proof = schemaProof(schema);
  if (tool.registry || !entry.test(tool.dll) || !imageId.test(tool.id) || !/^[a-f0-9]{64}$/.test(p.containerId)
      || !tool.tables.length || tool.tables.some(t => !Object.hasOwn(schema.tables, t))) throw unavailable();
  const password = 'Sp9!' + randomBytes(32).toString('hex');
  const task = 'cds-example-' + attempt;
  const objects = tool.tables.map(t => `[dbo].[${t.slice(4)}]`);
  const before = await rowTotal(shell, p, db, tool, guard);
  const deadline = Date.now() + 120_000;
  const current = () => { guard(); if (Date.now() > deadline) throw unknown(); };
  const command = async (cmd: string, timeout: number, admission: Guard | 'cleanup', stdin?: string) => {
    if (admission !== 'cleanup') admission();
    let dispatched = false;
    const result = await shell.exec(cmd, { executionLane: 'operation', timeout, stdin,
      ...(admission === 'cleanup'
        ? { executionPurpose: 'temporary-cleanup', beforeStart: () => { dispatched = true; } }
        : { beforeStart: admission }) }).catch(error => {
      // The reserved queue also has a hard cap. Only an undispatched cleanup
      // may wait once for an ordinary slot. Never retry a started command.
      if (admission !== 'cleanup' || dispatched || !(error instanceof OperationExecutionError)
          || !['capacity', 'deadline'].includes(error.code)) throw error;
      return shell.exec(cmd, { executionLane: 'operation', timeout, beforeStart: () => { dispatched = true; } });
    });
    if (result.exitCode !== 0) throw unknown();
    return result.stdout.trim();
  };
  const network = await command(`docker network create --internal ${task}`, 10_000, current);
  if (!/^[0-9a-f]{64}$/.test(network)) throw unknown();
  let connected = false, issued = false, started = false;
  try {
    await command(`docker network connect --alias preview-sql ${network} ${p.containerId}`, 10_000, current);
    connected = true;
    await armCleanup(shell, p, db, attempt, current);
    // Nothing could have touched application rows or issued a login before this point.
    current();
    recordAttempt();
    issued = true;
    const created = await batch(shell, p.containerId, `USE [${p.database}];
BEGIN TRANSACTION;
${verify(p, db)}
${checkIdle(db)}
${proof.validate}
IF EXISTS (SELECT 1 FROM sys.triggers WHERE is_disabled=0 AND parent_id IN (${objects.map(t => `OBJECT_ID(N'${t}',N'U')`).join(',')}))
  OR EXISTS (SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id=DATABASE_PRINCIPAL_ID('public')
    AND state IN ('G','W') AND ((class=1 AND OBJECTPROPERTY(major_id,'IsMSShipped')=0)
      OR class=3 OR (class=0 AND permission_name IN ('SELECT','INSERT','UPDATE','DELETE','EXECUTE','ALTER','CONTROL','CREATE TABLE'))))
  THROW 51000, 'Unexpected public privileges or triggers', 1;
CREATE LOGIN [${login}] WITH PASSWORD=${literal(password)}, SID=0x${attempt}, DEFAULT_DATABASE=[${p.database}], CHECK_POLICY=ON;
CREATE USER [${login}] FOR LOGIN [${login}] WITH DEFAULT_SCHEMA=[dbo];
${objects.map(t => `GRANT SELECT, INSERT ON OBJECT::${t} TO [${login}];`).join('\n')}
COMMIT TRANSACTION;
SELECT 'CDS_EXAMPLE_GRANTED';`, current, true);
    if (!created.includes('CDS_EXAMPLE_GRANTED')) throw unknown();
    // Secrets are never in docker inspect, argv, operator arguments or output.
    const input = [
      `Server=preview-sql,1433;Database=${p.database};User ID=${login};Password=${password};Encrypt=True;TrustServerCertificate=True`,
      p.projectId, p.branchId, p.resourceId, '',
    ].join('\n');
    const launch = `IFS= read -r PreviewData__ConnectionString; IFS= read -r CDS_PROJECT_ID; IFS= read -r CDS_BRANCH; IFS= read -r CDS_SQL_RESOURCE; export PreviewData__ConnectionString CDS_PROJECT_ID CDS_BRANCH CDS_SQL_RESOURCE; exec dotnet ${tool.dll} examples`;
    const ms = deadline - Date.now();
    if (ms < 5000) throw unknown();
    started = true;
    const output = await command(`docker run --rm -i --pull=never --name ${task} --label cds.example=${attempt} --network ${network} --read-only --tmpfs /tmp:noexec,nosuid,size=32m --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges --log-driver=none --pids-limit 128 --memory 512m --cpus 1 -e DOTNET_ENVIRONMENT=CdsPreview -e current_env=cds -e PreviewData__Server=preview-sql,1433 --entrypoint /bin/sh ${tool.id} -ceu '${launch}'`,
      Math.min(ms, 75_000), current, input);
    started = false;
    if (!/^Goose AssemblyVersion=\d+\.\d+\.\d+\.\d+ examples 已提交$/.test(output)) throw unknown();
  } finally {
    let cleaned = true;
    if (started) {
      // Stop only a container from this attempt and immutable tool image.
      try {
        const existing = await command(`docker ps -aq --no-trunc --filter 'name=^/${task}$' --filter label=cds.example=${attempt} --filter ancestor=${tool.id}`, 5000, 'cleanup');
        if (existing) {
          if (!/^[a-f0-9]{64}$/.test(existing)) throw unknown();
          await command(`docker rm -f ${existing}`, 10_000, 'cleanup');
        }
      } catch { cleaned = false; }
    }
    if (issued) {
      try {
        await retireExampleLogin(shell, p, db, attempt, () => {});
      } catch { cleaned = false; }
    }
    if (connected) {
      try { await command(`docker network disconnect ${network} ${p.containerId}`, 10_000, 'cleanup'); }
      catch { cleaned = false; }
    }
    try { await command(`docker network rm ${network}`, 10_000, 'cleanup'); } catch { cleaned = false; }
    if (!cleaned) throw unknown();
  }
  // The launch deadline must not discard a valid receipt after slow cleanup.
  // The proof has its own bounded SQL timeout and still rechecks the binding.
  if (await rowTotal(shell, p, db, tool, guard) - before !== tool.rows) throw unknown();
  return tool.rows;
}
