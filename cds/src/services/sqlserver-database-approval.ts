import type { InfraService, IShellExecutor } from '../types.js';
import { databaseApprovalBinding } from './database-approval-binding.js';
import { DatabaseApprovalError } from './operator-receipt.js';

const officialServer = /^mcr\.microsoft\.com\/mssql\/server(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const containerId = /^[a-f0-9]{64}$/;

export function validatedName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)
      || /^(master|model|msdb|tempdb|mssqlsystemresource)$/i.test(value)) {
    throw new DatabaseApprovalError('sqlserver_create_only');
  }
  return value;
}

// Extract a single identifier. Neither the incoming SQL nor a caller-supplied target
// survives preparation. In particular sqlcmd directives and file options aren't SQL.
function requestedName(args: Record<string, unknown>): string {
  if (Object.keys(args).some(key => !['projectId', 'branchId', 'resourceId', 'sql'].includes(key))
      || typeof args.sql !== 'string' || args.sql.length > 100_000) throw new DatabaseApprovalError('sqlserver_create_only');
  const match = /^CREATE\s+DATABASE\s+(?:\[([A-Za-z0-9_]+)\]|([A-Za-z0-9_]+))(?:\s*;)?$/i.exec(args.sql.trim());
  return validatedName(match?.[1] ?? match?.[2]);
}

// Read only identity and ownership fields. Never copy a password out of Docker.
const fields = [
  '"id":{{json .Id}}', '"name":{{json .Name}}', '"image":{{json .Image}}',
  '"running":{{json .State.Running}}', '"network":{{json .HostConfig.NetworkMode}}',
  '"managed":{{json (index .Config.Labels "cds.managed")}}', '"type":{{json (index .Config.Labels "cds.type")}}',
  '"instance":{{json (index .Config.Labels "cds.instance")}}', '"project":{{json (index .Config.Labels "cds.project.id")}}',
  '"service":{{json (index .Config.Labels "cds.service.id")}}',
].join(',');
const inspect = `docker container inspect --format '{${fields}}'`;

// CDS starts new containers by immutable image ID, so Config.Image often has no
// repository name. Verify the running image locally, without pulling a new tag.
async function matchesRunningImage(shell: IShellExecutor, image: unknown, configured: string): Promise<boolean> {
  if (typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image)) return false;
  const result = await shell.exec(`docker image inspect --format '[{{json .RepoTags}},{{json .RepoDigests}}]' ${image}`,
    { timeout: 5000, executionLane: 'observation' });
  if (result.exitCode !== 0) return false;
  const digest = configured.split('@')[1];
  const refs = JSON.parse(result.stdout);
  return Array.isArray(refs) && refs.flat().some(ref => typeof ref === 'string'
    && officialServer.test(ref) && (!digest || ref.endsWith('@' + digest)));
}

export async function inspectSqlServerTarget(shell: IShellExecutor, service: InfraService, instanceId: string): Promise<string> {
  if (service.scope === 'system' || service.status !== 'running' || !officialServer.test(service.dockerImage)
      || service.containerPort !== 1433 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(service.containerName || '')) {
    throw new DatabaseApprovalError('sqlserver_target_unavailable');
  }
  try {
    const result = await shell.exec(`${inspect} '${service.containerName}'`, { timeout: 5000, executionLane: 'observation' });
    const c = JSON.parse(result.stdout);
    if (result.exitCode === 0 && typeof c.id === 'string' && containerId.test(c.id)
        && c.name === '/' + service.containerName && c.running === true && c.managed === 'true' && c.type === 'infra'
        && c.instance === instanceId && c.project === service.projectId && c.service === service.id
        && typeof c.network === 'string' && c.network && !/^(host$|container:)/.test(c.network)
        && await matchesRunningImage(shell, c.image, service.dockerImage)) return c.id;
  } catch { /* A Docker error can contain command lines. */ }
  throw new DatabaseApprovalError('sqlserver_target_unavailable');
}

// Both paths use the existing container-local credentials and the same immutable
// Docker ID. The shell program goes over stdin, never the host or container argv.
const checkClient = `set -eu
client=/opt/mssql-tools18/bin/sqlcmd
[ -x "$client" ] || client=/opt/mssql-tools/bin/sqlcmd
[ -x "$client" ] || exit 21
export SQLCMDPASSWORD="\${MSSQL_SA_PASSWORD:-\${SA_PASSWORD:-}}"
[ -n "$SQLCMDPASSWORD" ] || exit 22
unset SQLCMDINI
`;

// Internal only. The shell script must be a fixed server-side template.
export async function sqlServerClient(shell: IShellExecutor, id: string, beforeStart: () => void,
  script: string, timeout: number, failure: DatabaseApprovalError['code']) {
  if (!containerId.test(id)) throw new DatabaseApprovalError('sqlserver_target_unavailable');
  let result;
  try {
    beforeStart(); // Direct executors do not have a dispatch hook.
    result = await shell.exec(`docker exec -i ${id} /bin/sh -s`, {
      executionLane: 'operation', beforeStart, timeout, stdin: checkClient + script,
    });
  } catch (error) {
    if (error instanceof DatabaseApprovalError) throw error;
    throw new DatabaseApprovalError(failure);
  }
  if (result.exitCode === 21) throw new DatabaseApprovalError('sqlserver_client_unavailable');
  if (result.exitCode === 22) throw new DatabaseApprovalError('sqlserver_auth_unavailable');
  return result;
}

async function runClient(shell: IShellExecutor, id: string, beforeStart: () => void, create?: string): Promise<void> {
  if (!containerId.test(id)) throw new DatabaseApprovalError('sqlserver_target_unavailable');
  const database = create === undefined ? undefined : validatedName(create);
  const script = database ? `exec "$client" -S tcp:127.0.0.1,1433 -d master -U sa -C -b -x -l 5 -t 30 -h -1 -W <<'CDS_BATCH'
CREATE DATABASE [${database}];
GO
SET NOCOUNT ON;
IF EXISTS (SELECT 1 FROM sys.databases WHERE name = N'${database}' AND state = 0)
  SELECT 'CDS_DATABASE_ONLINE';
GO
CDS_BATCH
` : 'echo CDS_CLIENT_READY\n';
  const failure = database ? 'sqlserver_execution_failed' : 'sqlserver_target_unavailable';
  const result = await sqlServerClient(shell, id, beforeStart, script, database ? 45_000 : 5000, failure);
  if (database && result.exitCode !== 0) {
    const output = result.stdout + '\n' + result.stderr;
    if (/\bMsg 1801,/.test(output)) throw new DatabaseApprovalError('sqlserver_database_exists');
    if (/\bMsg 18456,|Login failed for user/i.test(output)) throw new DatabaseApprovalError('sqlserver_auth_unavailable');
  }
  const marker = database ? 'CDS_DATABASE_ONLINE' : 'CDS_CLIENT_READY';
  if (result.exitCode !== 0 || !result.stdout.split('\n').some(line => line.trim() === marker)) {
    throw new DatabaseApprovalError(failure);
  }
}

export async function resolveSqlServerCreation(input: {
  args: Record<string, unknown>;
  service: InfraService;
  shell: IShellExecutor;
  environment: Record<string, string>;
  instanceId: string;
  privateDirectory: string;
  executing: boolean;
  beforeStart: () => void;
}) {
  const { args, service, shell, environment, instanceId, privateDirectory, executing } = input;
  const approved = args.databaseTarget as { database?: unknown } | undefined;
  const database = executing ? validatedName(approved?.database) : requestedName(args);
  if (args.projectId !== service.projectId || typeof args.branchId !== 'string' || args.resourceId !== 'infra:' + service.id) {
    throw new DatabaseApprovalError('sqlserver_target_unavailable');
  }
  const password = environment.MSSQL_SA_PASSWORD || environment.SA_PASSWORD;
  if (!password?.trim()) throw new DatabaseApprovalError('sqlserver_auth_unavailable');
  const id = await inspectSqlServerTarget(shell, service, instanceId);
  const identity = {
    version: 1, runtime: 'sqlserver', action: 'createDatabase', database, port: service.hostPort,
    projectId: service.projectId, branchId: args.branchId, resourceId: args.resourceId,
    serviceId: service.id, serviceCreatedAt: service.createdAt || '', containerId: id, user: 'sa',
  } as const;
  const binding = databaseApprovalBinding(privateDirectory, { ...identity, instanceId, image: service.dockerImage }, password);
  if (!executing) await runClient(shell, id, input.beforeStart);
  return { ...identity, binding };
}

export async function createSqlServerDatabase(
  shell: IShellExecutor, target: Awaited<ReturnType<typeof resolveSqlServerCreation>>, beforeStart: () => void,
) {
  await runClient(shell, target.containerId, beforeStart, target.database);
  return { action: target.action, database: target.database, online: true };
}
