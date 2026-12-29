import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BranchEntry, BuildProfile, CdsConfig, InfraService, IShellExecutor } from '../types.js';
import { isRemoteExecutorOwned } from './executor-ownership.js';
import { detectInfraKind } from './infra-exposure-audit.js';
import { cdsEnvPrefix } from './infra-credential-env.js';
import { resolveBranchEnvLayers } from './branch-env-layers.js';
import { resolveEnvTemplates } from './compose-parser.js';
import { databaseApprovalBinding } from './database-approval-binding.js';
import type { OperatorOpDef } from './operator-console.js';
import { DatabaseApprovalError, SQLSERVER_PREVIEW } from './operator-receipt.js';
import { computeCdsInstanceId } from './orphan-container-reaper.js';
import { isPreviewInstance } from './preview-instance.js';
import { inspectSqlServerTarget } from './sqlserver-database-approval.js';
import { checkEmptyDatabase, grantPreviewReads, prepareDatabase, previewArgs, previewOwner, verifyPreviewDatabase,
  type PreparedDatabase } from './sqlserver-preview-batch.js';
import type { StateService } from './state.js';

interface Dependencies { stateService: StateService; shell: IShellExecutor; config: CdsConfig }
type Args = ReturnType<typeof previewArgs>;
type Env = Record<string, string>;
const changed = () => new DatabaseApprovalError('sqlserver_target_changed');
const configError = () => new DatabaseApprovalError('sqlserver_preview_config');
const uncertain = () => new DatabaseApprovalError('sqlserver_preview_unknown');
const enabled = 'DatabaseMigration__Enabled';
const seed = 'DatabaseMigration__SeedEnabled';
const host = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const privateDir = (s: StateService) => path.join(path.dirname(s.getCacheBase()), 'sqlserver-preview');
const recordFile = (s: StateService, branch: BranchEntry, profileId: string) =>
  path.join(privateDir(s), digest(JSON.stringify([branch.projectId, branch.id, profileId])) + '.json');

// Only the master can verify the bound SQL container and run the post-start grants.
// Use the actual deployment profiles, including replayed versions and overrides.
export function requiresLocalSqlServerPreview(state: StateService, branch: BranchEntry, profiles: BuildProfile[], env?: Env) {
  return profiles.some(profile => (profile.env?.[enabled] ?? env?.[enabled]) !== 'false'
    && fs.existsSync(recordFile(state, branch, profile.id)));
}

function service(state: StateService, projectId: string, resource: string) {
  const s = state.getInfraServiceForProjectAndId(projectId, resource.slice('infra:'.length));
  if (!s || s.projectId !== projectId || s.scope === 'system' || s.status !== 'running' || !host.test(s.containerName)) throw configError();
  return s;
}

function references(env: Env, s: InfraService) {
  return Object.values(env).some(value => {
    try {
      const name = new URL(value).hostname.toLowerCase();
      return [s.id, s.containerName].some(alias => name === alias.toLowerCase());
    } catch { return false; }
  });
}

function checkEnv(a: Args, env: Env, config: InfraService, deploying: boolean) {
  const expected: Env = {
    ASPNETCORE_ENVIRONMENT: 'CdsPreview', DOTNET_ENVIRONMENT: 'CdsPreview', current_env: 'cds',
    CDS_PROJECT_ID: a.projectId, CDS_BRANCH: a.branchId, CDS_SQL_RESOURCE: a.resourceId,
    DatabaseMigration__Server: a.resourceId.slice(6) + ',1433', DatabaseMigration__TargetDatabase: a.database,
    [enabled]: deploying ? 'true' : 'false',
  };
  const meta = Object.entries(env).filter(([k]) => /^apollo(__|:)MetaServer$/i.test(k));
  if (Object.entries(expected).some(([key, value]) => env[key] !== value)
      || !(deploying ? ['true', 'false'] : ['false']).includes(env[seed])
      || !meta.length || meta.some(([, value]) => !references({ value }, config))
      || Object.keys(env).some(k => /^DatabaseMigration(__|:)/i.test(k) && !Object.hasOwn(expected, k) && k !== seed)) throw configError();
}

// Both approval passes and the deployment callback resolve from current state.
// Bind the actual app image and config, never a caller-provided connection string.
function snapshot(deps: Dependencies, a: Args, deploying: boolean) {
  const { stateService: state, config } = deps;
  const b = state.getBranch(a.branchId);
  if (isPreviewInstance() || !b || b.mirror || b.archive || b.deleting || b.projectId !== a.projectId) throw configError();
  // At approval the recorded owner is the only placement we can check. On
  // deployment the master-only launch hook proves locality. executorId can
  // still point to the previous host after explicitly choosing the master.
  if (!deploying && isRemoteExecutorOwned(b.executorId)) throw new DatabaseApprovalError('sqlserver_preview_local_only');
  const sql = service(state, a.projectId, a.resourceId);
  const appConfig = service(state, a.projectId, a.configResourceId);
  const redis = service(state, a.projectId, a.redisResourceId);
  const resolve = (branch: BranchEntry) => resolveBranchEnvLayers(state, branch, {
    jwtIssuer: config.jwt.issuer, previewHost: config.previewDomain || config.rootDomains?.[0],
  }).profiles;
  const target = resolve(b).find(p => p.effective.id === a.profileId);
  if (!target || target.envError || target.isExtra) throw configError();
  const profile = target.effective;
  const image = profile.dockerImage;
  const sha = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]*:sha-([a-f0-9]{40})$/.exec(image)?.[1];
  if (!sha || !profile.prebuiltImage || profile.command || profile.entrypoint !== undefined || profile.staticWeb) throw configError();
  const env = Object.fromEntries(target.provenance.map(v => [v.key, v.value]));
  checkEnv(a, env, appConfig, deploying);
  for (const other of state.getBranchesForProject(b.projectId)) {
    if (other.id === b.id) continue;
    for (const p of resolve(other)) {
      const vars = Object.fromEntries(p.provenance.map(v => [v.key, v.value]));
      if (p.envError || references(vars, appConfig) || (vars.CDS_SQL_RESOURCE === a.resourceId &&
          vars.DatabaseMigration__TargetDatabase?.toLowerCase() === a.database.toLowerCase())) {
        throw new DatabaseApprovalError('sqlserver_preview_shared');
      }
    }
  }
  const variables = state.getCustomEnv(b.projectId);
  const infraEnv = (s: InfraService) => resolveEnvTemplates(s.env || {}, variables);
  const server = infraEnv(sql);
  const admin = server.MSSQL_SA_PASSWORD || server.SA_PASSWORD;
  const configEnv = infraEnv(appConfig);
  const business = configEnv.DB_PASSWORD;
  // Use the same ACL / --requirepass proof as the ordinary project runtime.
  // Never read a branch-supplied credential by name.
  const derived = state.getCdsEnvVars(a.projectId);
  const prefix = 'CDS_' + cdsEnvPrefix(redis.id);
  if (state.getInfraServicesForProject(a.projectId).some(s => s.id !== redis.id &&
      cdsEnvPrefix(s.id) === cdsEnvPrefix(redis.id))) throw configError();
  const user = derived[prefix + '_USER'];
  const password = derived[prefix + '_PASSWORD'];
  if (!admin || !business || admin === business || !/^[\x20-\x7e]{8,128}$/.test(business) || business.includes('${')
      || detectInfraKind(redis.dockerImage) !== 'redis' || redis.containerPort !== 6379
      || [user, password].some(v => v && (/[,\r\n\0]/.test(v) || v.includes('${') || v.trim() !== v))) throw configError();
  const lock = [redis.containerName + ',defaultDatabase=0', user && `user=${user}`, password && `password=${password}`].filter(Boolean).join(',');
  const instance = computeCdsInstanceId(config.repoRoot);
  const stableEnv = target.provenance
    .filter(v => v.key !== enabled && v.key !== seed && !['platform-injected', 'cds-builtin', 'cds-derived', 'mirror'].includes(v.source))
    .map(v => [v.key, v.value] as const).sort(([x], [y]) => x.localeCompare(y));
  const identities = [sql, appConfig, redis].map(s => [s.id, s.createdAt, s.containerName, s.dockerImage, s.hostPort]);
  const binding = databaseApprovalBinding(privateDir(state), {
    version: 1, instance, args: a, branch: [b.branch, b.createdAt], identities, image, stableEnv,
  }, JSON.stringify([admin, configEnv, lock]));
  return { sql, appConfig, instance, image, sha, binding, business, lock, stableEnv };
}

async function resolve(deps: Dependencies, a: Args, deploying = false) {
  const current = snapshot(deps, a, deploying);
  const beforeStart = () => {
    if (snapshot(deps, a, deploying).binding !== current.binding) throw changed();
  };
  const containerId = await inspectSqlServerTarget(deps.shell, current.sql, current.instance);
  const inspected = await deps.shell.exec(`docker image inspect --format '{{.Id}}' '${current.image}'`,
    { timeout: 5000, executionLane: 'observation' });
  const imageId = inspected.stdout.trim();
  if (inspected.exitCode !== 0 || !/^sha256:[a-f0-9]{64}$/.test(imageId)) throw configError();
  const migrationLogin = 'cds_migrate_' + digest(previewOwner(a) + '|' + a.database).slice(0, 20);
  if (migrationLogin.toLowerCase() === a.login.toLowerCase()) throw configError();
  const plan = { ...a, containerId, migrationLogin };
  const target = { runtime: 'sqlserver', containerId, database: a.database, migrationLogin, owner: previewOwner(a),
    commitSha: current.sha, image: current.image, imageId, binding: current.binding };
  beforeStart();
  return { ...current, plan, target, beforeStart };
}

type Target = Awaited<ReturnType<typeof resolve>>['target'];
interface RecordData {
  args: Args; target: Target; db: PreparedDatabase; nonce: string; expires: number; granted: boolean;
}

function signature(state: StateService, data: RecordData) {
  return databaseApprovalBinding(privateDir(state), { purpose: 'preview-manifest', data }, '');
}

// A project role can use only the already-granted table set of this branch.
// Never expose the manifest (including its migration material) to the browser.
export function previewReadGrants(state: StateService, branch: BranchEntry, resourceId: string) {
  return state.getEffectiveProfilesForBranch(branch).flatMap(profile => {
    const file = recordFile(state, branch, profile.id);
    if (!fs.existsSync(file)) return [];
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const data: RecordData = saved.data;
    if (saved.signature !== signature(state, data)) throw changed();
    const args = previewArgs(data.args);
    if (!data.granted || data.expires <= Date.now() || args.resourceId !== resourceId
        || args.projectId !== branch.projectId || args.branchId !== branch.id || args.profileId !== profile.id) return [];
    return [{ database: args.database, guid: data.db.guid, resource: data.target.containerId,
      ownerProperty: args.ownerProperty, owner: previewOwner(args), login: args.login, sid: data.db.businessSid,
      tables: args.readTables, expiresAt: data.expires }];
  });
}

function credential(state: StateService, target: Target, nonce: string) {
  return 'Cd9!' + databaseApprovalBinding(privateDir(state), { purpose: 'preview-login', target }, nonce);
}

function writeRecord(state: StateService, file: string, data: RecordData, create: boolean) {
  const tmp = file + '.' + randomBytes(12).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify({ data, signature: signature(state, data) }), { mode: 0o600, flag: 'wx' });
    if (create) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function sqlServerPreviewOperation(deps: Dependencies): OperatorOpDef {
  const state = deps.stateService;
  async function prepare(a: Args) {
    const branch = state.getBranch(a.branchId);
    if (!branch || branch.projectId !== a.projectId) throw changed();
    const file = recordFile(state, branch, a.profileId);
    if (fs.existsSync(file)) throw new DatabaseApprovalError('sqlserver_preview_conflict');
    const resolved = await resolve(deps, a);
    const empty = await checkEmptyDatabase(deps.shell, resolved.plan, resolved.beforeStart);
    const databaseTarget = { ...resolved.target, empty };
    return { ...resolved, file, databaseTarget };
  }
  return {
    id: SQLSERVER_PREVIEW, name: '初始化 SQL Server 预览库', danger: 'destructive',
    description: '确认独占空库、创建两个登录并绑定指定提交的迁移配置。部署后只给业务账号授予指定表的查询权限。',
    confirmText: '确认初始化预览库', estimatedSeconds: 15,
    async prepareArgs(args) {
      const a = previewArgs(args);
      const { databaseTarget } = await prepare(a);
      return { ...a, databaseTarget };
    },
    async run({ actor }, args) {
      const { databaseTarget, ...raw } = args || {};
      const a = previewArgs(raw);
      const s = await prepare(a);
      if (!isDeepStrictEqual(s.databaseTarget, databaseTarget)) throw changed();
      const nonce = randomBytes(32).toString('hex');
      const branch = state.getBranch(a.branchId)!;
      const audit = (success: boolean) => {
        state.appendActivityLog(a.projectId, { type: 'resource-data-query', branchId: a.branchId, branchName: branch.branch,
          actor, resourceId: a.resourceId, resourceName: s.sql.name, result: success ? 'success' : 'failed',
          note: `SQL Server 预览库 ${a.database} 初始化${success ? '完成，等待部署' : '未确认，请核实实际状态'}` });
        state.save();
      };
      try {
        const db = await prepareDatabase(deps.shell, s.plan, s.databaseTarget.empty, s.beforeStart,
          s.business, credential(state, s.target, nonce));
        writeRecord(state, s.file, { args: a, target: s.target, db, nonce, expires: Date.now() + 86_400_000, granted: false }, true);
        state.recordDestructiveOp({ type: 'other', projectId: a.projectId, triggeredBy: actor, summary: `初始化 SQL Server 预览库 ${a.database}` });
        audit(true);
        return { summary: '预览库和账号已准备，等待指定提交开启迁移并部署。', details: { prepared: true } };
      } catch (error) {
        try { audit(false); } catch { /* Preserve the uncertain result. */ }
        throw error instanceof DatabaseApprovalError ? error : uncertain();
      }
    },
  };
}

export interface MigrationRuntime {
  env: Env; imageId: string; commitSha?: string; defaultEntrypoint: boolean;
}

// Only invoked at the final env-file boundary. Nothing is written to the
// branch, effective-config, deployment plan, container command or approval.
export async function attachSqlServerPreview(deps: Dependencies & {
  entry: BranchEntry; assertCurrent?: (step: string) => void; actor?: string | null;
}, profileId: string, runtime: MigrationRuntime) {
  const { stateService: state, entry, shell } = deps;
  if (runtime.env[enabled] !== 'true') return;
  const file = recordFile(state, entry, profileId);
  if (!fs.existsSync(file)) return; // Existing manually managed deployments.
  let data: RecordData;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = saved.data;
    if (signature(state, data) !== saved.signature || data.expires <= Date.now()) throw changed();
  } catch { throw changed(); }
  const a = previewArgs(data.args);
  if (a.branchId !== entry.id || a.projectId !== entry.projectId || a.profileId !== profileId ||
      !runtime.defaultEntrypoint || runtime.imageId !== data.target.imageId ||
      (runtime.commitSha && runtime.commitSha !== data.target.commitSha)) throw changed();
  const s = await resolve(deps, a, true);
  if (!isDeepStrictEqual(data.target, s.target) || s.stableEnv.some(([key, value]) => runtime.env[key] !== value)) throw changed();
  checkEnv(a, runtime.env, s.appConfig, true);
  const beforeStart = () => {
    deps.assertCurrent?.('SQL Server preview');
    if (Date.now() >= data.expires) throw changed();
    s.beforeStart();
  };
  await verifyPreviewDatabase(shell, s.plan, data.db, beforeStart);
  beforeStart();
  const password = credential(state, s.target, data.nonce);
  runtime.env.DatabaseMigration__ConnectionString = `Server=${runtime.env.DatabaseMigration__Server};Database=${a.database};User ID=${s.plan.migrationLogin};Password=${password};Encrypt=True;TrustServerCertificate=True`;
  runtime.env.DatabaseMigration__Redis = s.lock;
  runtime.env.DatabaseMigration__Owner = previewOwner(a);
  if (data.granted) return;
  return async () => {
    try {
      await grantPreviewReads(shell, s.plan, data.db, beforeStart);
      writeRecord(state, file, { ...data, granted: true }, false);
      state.appendActivityLog(a.projectId, { type: 'resource-data-query', branchId: entry.id, branchName: entry.branch,
        actor: deps.actor || 'cds', resourceId: a.resourceId, resourceName: s.sql.name, result: 'success',
        note: `已核对 EF 历史，授予 ${a.login} 查询 ${a.readTables.join('、')} 的权限` });
      state.save();
    } catch { throw new Error('预览库业务授权未确认。请核实 EF 历史、归属和指定表权限，勿重放初始化。'); }
  };
}
