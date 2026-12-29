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
import { backupPreview, inspectPreviewSchema, pendingMigrations, rotateMigrationLogin, schemaContract,
  schemaProof, type Schema } from './sqlserver-upgrade-batch.js';
import { DatabaseApprovalError, SQLSERVER_PREVIEW, SQLSERVER_UPGRADE, sqlServerUpgradeArgs } from './operator-receipt.js';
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
const legacyFile = (s: StateService, branch: BranchEntry, profileId: string) =>
  path.join(privateDir(s), digest(JSON.stringify([branch.projectId, branch.id, profileId])) + '.json');

// The first database keeps the original path. Additional bindings have their
// own signed files, so switching the profile back never replaces a prior grant.
function recordFiles(state: StateService, branch: BranchEntry, profileId: string) {
  const first = legacyFile(state, branch, profileId);
  const dir = privateDir(state);
  if (!fs.existsSync(dir)) return [];
  const prefix = path.basename(first, 'json');
  return [...(fs.existsSync(first) ? [first] : []), ...fs.readdirSync(dir).filter(n => n.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(n.slice(prefix.length)))
    .map(n => path.join(dir, n))];
}

function recordFile(state: StateService, branch: BranchEntry, profile: string, resource: string, database: string) {
  const first = legacyFile(state, branch, profile);
  const extra = first.slice(0, -4) + digest(JSON.stringify([resource, database.toLowerCase()])) + '.json';
  if (!fs.existsSync(first)) return fs.existsSync(extra) ? extra : first;
  const { args } = readRecord(state, first);
  return args.resourceId === resource && args.database.toLowerCase() === database.toLowerCase() ? first : extra;
}

// Only the master can verify the bound SQL container and run the post-start grants.
// Use the actual deployment profiles, including replayed versions and overrides.
export function requiresLocalSqlServerPreview(state: StateService, branch: BranchEntry, profiles: BuildProfile[], env?: Env) {
  return profiles.some(profile => (profile.env?.[enabled] ?? env?.[enabled]) !== 'false'
    && recordFiles(state, branch, profile.id).length > 0);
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
function resolvedProfiles({ stateService, config }: Dependencies, branch: BranchEntry) {
  return resolveBranchEnvLayers(stateService, branch, {
    jwtIssuer: config.jwt.issuer, previewHost: config.previewDomain || config.rootDomains?.[0],
  }).profiles;
}

function previewProfile(deps: Dependencies, branch: BranchEntry, profileId: string) {
  const target = resolvedProfiles(deps, branch).find(p => p.effective.id === profileId);
  if (!target || target.envError || target.isExtra) throw configError();
  const image = target.effective.dockerImage;
  const sha = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]*:sha-([a-f0-9]{40})$/.exec(image)?.[1];
  return { target, image, sha };
}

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
  const { target, image, sha } = previewProfile(deps, b, a.profileId);
  const profile = target.effective;
  if (!sha || !profile.prebuiltImage || profile.command || profile.entrypoint !== undefined || profile.staticWeb) throw configError();
  const env = Object.fromEntries(target.provenance.map(v => [v.key, v.value]));
  checkEnv(a, env, appConfig, deploying);
  for (const other of state.getBranchesForProject(b.projectId)) {
    if (other.id === b.id) continue;
    for (const p of resolvedProfiles(deps, other)) {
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
interface Upgrade extends Schema {
  target: Target; readTables: string[]; baseline: string; expires: number;
  stage: 'approved' | 'running'; backupId?: string;
}
interface RecordData {
  readExpires?: number;
  upgrade?: Upgrade;
  lastUpgrade?: { commitSha: string; backupId: string; completedAt: number };
  args: Args; target: Target; db: PreparedDatabase; nonce: string; expires: number; granted: boolean;
}

function signature(state: StateService, data: RecordData) {
  return databaseApprovalBinding(privateDir(state), { purpose: 'preview-manifest', data }, '');
}

const readLifetime = 7 * 86_400_000;
function readRecord(state: StateService, file: string): RecordData {
  if (!fs.existsSync(file)) throw new DatabaseApprovalError('sqlserver_upgrade_binding');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.signature !== signature(state, saved.data)) throw changed();
    previewArgs(saved.data.args);
    return saved.data;
  } catch { throw changed(); }
}

// A project role can use only the already-granted table set of this branch.
// Never expose the manifest (including its migration material) to the browser.
export function previewReadGrants(state: StateService, branch: BranchEntry, resourceId: string) {
  return state.getEffectiveProfilesForBranch(branch).flatMap(profile =>
    recordFiles(state, branch, profile.id).flatMap(file => {
      const data = readRecord(state, file);
      const args = data.args;
      // Never revive existing grants when upgrading a controller.
      const expiresAt = data.readExpires ?? data.expires;
      if (!data.granted || expiresAt <= Date.now() || args.resourceId !== resourceId
          || args.projectId !== branch.projectId || args.branchId !== branch.id || args.profileId !== profile.id) return [];
      return [{ database: args.database, guid: data.db.guid, resource: data.target.containerId,
        ownerProperty: args.ownerProperty, owner: previewOwner(args), login: args.login, sid: data.db.businessSid,
        tables: args.readTables, expiresAt }];
    }));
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
    const file = recordFile(state, branch, a.profileId, a.resourceId, a.database);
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
}, profileId: string, runtime: MigrationRuntime): Promise<((() => Promise<void>) & { abort?: () => Promise<void> }) | undefined> {
  const { stateService: state, entry, shell } = deps;
  if (runtime.env[enabled] !== 'true') return;
  if (!recordFiles(state, entry, profileId).length) return; // Existing manually managed deployments.
  const file = recordFile(state, entry, profileId, runtime.env.CDS_SQL_RESOURCE, runtime.env.DatabaseMigration__TargetDatabase || '');
  const data = readRecord(state, file);
  if (data.upgrade) return deliverUpgrade(deps, profileId, runtime, file, data, data.upgrade);
  if (data.expires <= Date.now()) throw changed();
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
      if (!isDeepStrictEqual(readRecord(state, file), data)) throw changed();
      writeRecord(state, file, { ...data, granted: true, readExpires: Date.now() + readLifetime }, false);
      state.appendActivityLog(a.projectId, { type: 'resource-data-query', branchId: entry.id, branchName: entry.branch,
        actor: deps.actor || 'cds', resourceId: a.resourceId, resourceName: s.sql.name, result: 'success',
        note: `已核对 EF 历史，授予 ${a.login} 查询 ${a.readTables.join('、')} 的权限` });
      state.save();
    } catch { throw new Error('预览库业务授权未确认。请核实 EF 历史、归属和指定表权限，勿重放初始化。'); }
  };
}

interface Library { projectId: string; branchId: string; profileId: string; resourceId: string; database: string }

function lookup(deps: Dependencies, keys: Library) {
  const state = deps.stateService;
  const b = state.getBranch(keys.branchId);
  if (!b || b.projectId !== keys.projectId || b.mirror || b.archive || b.deleting || isPreviewInstance()
      || isRemoteExecutorOwned(b.executorId) || !state.getEffectiveProfilesForBranch(b).some(p => p.id === keys.profileId)) {
    throw new DatabaseApprovalError('sqlserver_upgrade_binding');
  }
  const file = recordFile(state, b, keys.profileId, keys.resourceId, keys.database);
  const data = readRecord(state, file);
  const a = data.args;
  if (!data.granted || a.projectId !== keys.projectId || a.branchId !== keys.branchId ||
      a.resourceId !== keys.resourceId || a.profileId !== keys.profileId || a.database !== keys.database) {
    throw new DatabaseApprovalError('sqlserver_upgrade_binding');
  }
  const check = () => {
    if (!isDeepStrictEqual(readRecord(state, file), data) || state.getBranch(b.id) !== b ||
        b.mirror || b.archive || b.deleting || isRemoteExecutorOwned(b.executorId)) throw changed();
  };
  return { data, file, check, branch: b };
}

// A signed record identifies the owner and logins even after the migration
// window closes. The browser and agent never receive the private record.
export async function previewSchema(deps: Dependencies, keys: Library) {
  const { data, check, branch } = lookup(deps, keys);
  const { stateService: state, shell, config } = deps;
  const sql = service(state, keys.projectId, keys.resourceId);
  const containerId = await inspectSqlServerTarget(shell, sql, computeCdsInstanceId(config.repoRoot));
  if (containerId !== data.target.containerId) throw changed();
  const plan = { ...data.args, containerId, migrationLogin: data.target.migrationLogin };
  const schema = await inspectPreviewSchema(shell, plan, data.db, check);
  check();
  const current = service(state, keys.projectId, keys.resourceId);
  if (current.containerName !== sql.containerName || current.createdAt !== sql.createdAt) throw changed();
  const { sha: commitSha } = previewProfile(deps, branch, keys.profileId);
  const status = data.upgrade ? data.upgrade.stage === 'running' ? 'verify' :
    data.upgrade.expires > Date.now() ? 'approved' : 'expired' : data.lastUpgrade ? 'upgraded' : 'initialized';
  return { ...keys, ...schema, status, commitSha, readExpires: data.readExpires ?? data.expires,
    authorizedTables: data.args.readTables, lastUpgrade: data.lastUpgrade,
    ...(data.upgrade && { upgrade: { commitSha: data.upgrade.target.commitSha, expires: data.upgrade.expires,
      backupId: data.upgrade.backupId } }) };
}

export function sqlServerUpgradeOperation(deps: Dependencies): OperatorOpDef {
  const { stateService: state, shell } = deps;
  async function prepare(raw: Record<string, unknown> = {}) {
    if (Object.keys(raw).length !== sqlServerUpgradeArgs.length || !sqlServerUpgradeArgs.every(k => Object.hasOwn(raw, k))
        || ![raw.projectId, raw.branchId, raw.profileId, raw.resourceId, raw.database, raw.commitSha]
          .every(x => typeof x === 'string' && x.length > 0 && x.length <= 200)) throw configError();
    const keys = raw as unknown as Library;
    const { data, file, check } = lookup(deps, keys);
    if (data.upgrade && (data.upgrade.stage === 'running' || data.upgrade.expires > Date.now())) {
      throw new DatabaseApprovalError('sqlserver_upgrade_active');
    }
    const schema = schemaContract(raw.history, raw.tables);
    const a = previewArgs({ ...data.args, readTables: raw.readTables });
    const s = await resolve(deps, a);
    if (raw.commitSha !== s.sha || data.target.containerId !== s.target.containerId ||
        data.target.migrationLogin !== s.target.migrationLogin) throw changed();
    const guard = () => { check(); s.beforeStart(); };
    const current = await inspectPreviewSchema(shell, s.plan, data.db, guard);
    const pending = pendingMigrations(current, schema);
    if (!pending.length || !data.args.readTables.every(t => a.readTables.includes(t)) ||
        !a.readTables.every(t => Object.hasOwn(schema.tables, t)) ||
        current.readTables.some(t => !data.args.readTables.includes(t)) ||
        data.args.readTables.some(t => !current.readTables.includes(t))) throw new DatabaseApprovalError('sqlserver_upgrade_drift');
    const databaseTarget = { ...s.target, pending, applied: current.history, previous: data.args.readTables,
      baseline: digest(JSON.stringify(current)), revision: signature(state, data) };
    return { file, data, guard, schema, databaseTarget, target: s.target, a };
  }
  return {
    id: SQLSERVER_UPGRADE, name: '升级已绑定的 SQL Server 预览库', danger: 'destructive',
    description: '仅允许指定版本在原库备份校验后执行应用迁移。保留原库、关闭种子并核对迁移结果。',
    confirmText: '确认升级预览库', estimatedSeconds: 15,
    async prepareArgs(raw) {
      const { databaseTarget } = await prepare(raw);
      return { ...raw, databaseTarget };
    },
    async run({ actor }, input) {
      const { databaseTarget, ...raw } = input || {};
      const s = await prepare(raw);
      if (!isDeepStrictEqual(s.databaseTarget, databaseTarget)) throw changed();
      s.guard();
      writeRecord(state, s.file, { ...s.data, upgrade: { ...s.schema, target: s.target,
        baseline: s.databaseTarget.baseline, readTables: s.a.readTables, expires: Date.now() + 86_400_000, stage: 'approved' } }, false);
      state.recordDestructiveOp({ type: 'other', projectId: s.a.projectId, triggeredBy: actor,
        summary: `授权升级 SQL Server 预览库 ${s.a.database}，提交 ${s.target.commitSha}` });
      state.save();
      return { summary: '已批准一次升级。等待指定提交在关闭种子的情况下开启迁移并部署，尚未执行迁移。', details: { prepared: true } };
    },
  };
}

async function deliverUpgrade(deps: Dependencies & {
  entry: BranchEntry; assertCurrent?: (step: string) => void; actor?: string | null;
}, profileId: string, runtime: MigrationRuntime, file: string, data: RecordData, upgrade: Upgrade) {
  const { entry, stateService: state, shell } = deps;
  const a = previewArgs({ ...data.args, readTables: upgrade.readTables });
  if (upgrade.stage !== 'approved' || !data.granted || upgrade.expires <= Date.now() ||
      a.branchId !== entry.id || a.projectId !== entry.projectId || a.profileId !== profileId ||
      !runtime.defaultEntrypoint || runtime.imageId !== upgrade.target.imageId ||
      runtime.commitSha !== upgrade.target.commitSha || runtime.env[seed] !== 'false') throw changed();
  const s = await resolve(deps, a, true);
  if (!isDeepStrictEqual(s.target, upgrade.target) || s.stableEnv.some(([k, v]) => runtime.env[k] !== v)) throw changed();
  checkEnv(a, runtime.env, s.appConfig, true);
  let expected = data;
  const guard = () => {
    deps.assertCurrent?.('SQL Server upgrade');
    if (Date.now() >= upgrade.expires || !isDeepStrictEqual(readRecord(state, file), expected)) throw changed();
    s.beforeStart();
  };
  const validate = async () => {
    const current = await inspectPreviewSchema(shell, s.plan, data.db, guard);
    if (digest(JSON.stringify(current)) !== upgrade.baseline) throw new DatabaseApprovalError('sqlserver_upgrade_drift');
  };
  await validate();
  const proof = schemaProof(upgrade);
  const backupId = randomBytes(16).toString('hex');
  const audit = (success: boolean, note: string) => {
    state.appendActivityLog(a.projectId, { type: 'resource-data-query', branchId: entry.id, branchName: entry.branch,
      actor: deps.actor || 'cds', resourceId: a.resourceId, resourceName: s.sql.name, result: success ? 'success' : 'failed',
      note: `SQL Server ${a.database} · ${s.sha} · ${note} · cds-upgrade-${backupId}.bak` });
    state.save();
  };
  // Single-writer master. Check the signed revision again after every await.
  guard();
  expected = { ...data, upgrade: { ...upgrade, stage: 'running', backupId } };
  writeRecord(state, file, expected, false);
  // A cancelled deployment still has to retire the issued password. Keep
  // this guard independent of the deployment lease, but bind it to the exact
  // signed attempt. SQL verifies the original container, database and SIDs.
  const retire = async () => {
    const sameAttempt = () => {
      if (!isDeepStrictEqual(readRecord(state, file), expected)) throw changed();
    };
    try {
      await rotateMigrationLogin(shell, s.plan, data.db, credential(state, s.target, randomBytes(32).toString('hex')), sameAttempt);
    } catch {
      audit(false, '无法确认临时迁移密码已作废，请立即复核原库迁移账号');
      throw new DatabaseApprovalError('sqlserver_upgrade_unknown');
    }
  };
  const password = credential(state, s.target, randomBytes(32).toString('hex'));
  let rotationStarted = false;
  try {
    await backupPreview(shell, s.plan, data.db, backupId, guard);
    await validate();
    guard();
    audit(true, '迁移前备份已校验');
    rotationStarted = true;
    await rotateMigrationLogin(shell, s.plan, data.db, password, guard);
    guard();
  } catch (error) {
    // Even an unacknowledged ALTER LOGIN may have taken effect. If the
    // second rotation is uncertain, leave the signed attempt and backup ID
    // in place for verification, blocking both a replay and a new approval.
    if (rotationStarted) await retire();
    const backupFailed = error instanceof DatabaseApprovalError && error.code === 'sqlserver_upgrade_backup';
    audit(false, backupFailed ? '备份未确认，未交付迁移连接' : '未交付迁移连接，请复核状态');
    // No runtime received migration credentials. A new approval is required.
    if (isDeepStrictEqual(readRecord(state, file), expected)) {
      writeRecord(state, file, { ...data, readExpires: data.readExpires ?? data.expires, expires: 0, upgrade: undefined }, false);
    }
    throw error;
  }
  runtime.env.DatabaseMigration__ConnectionString = `Server=${runtime.env.DatabaseMigration__Server};Database=${a.database};User ID=${s.plan.migrationLogin};Password=${password};Encrypt=True;TrustServerCertificate=True`;
  runtime.env.DatabaseMigration__Redis = s.lock;
  runtime.env.DatabaseMigration__Owner = previewOwner(a);
  const abort = async () => {
    await retire();
    audit(false, '服务启动中断，已轮换临时迁移密码，请复核原库');
  };
  return Object.assign(async () => {
    try {
      try {
        await grantPreviewReads(shell, s.plan, data.db, guard, proof);
      } finally {
        await retire();
      }
      guard();
      writeRecord(state, file, { ...data, args: a, target: s.target, upgrade: undefined, expires: 0,
        readExpires: Date.now() + readLifetime, lastUpgrade: { backupId, commitSha: s.sha, completedAt: Date.now() } }, false);
      audit(true, '已核对迁移历史、表和列，授予指定表查询权限');
    } catch {
      audit(false, '升级结果待核实，请核对迁移历史、授权和原样本');
      throw new DatabaseApprovalError('sqlserver_upgrade_unknown');
    }
  }, { abort });
}
