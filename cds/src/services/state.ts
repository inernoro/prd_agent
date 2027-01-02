import { ExpiringReadCache } from './expiring-read-cache.js';
import { resolveBranchEnvLayers } from './branch-env-layers.js';
import { retiredExtraIds, retirementDigest } from './branch-retirement.js';
import { assertExpressDefinition, expressBaseline, GithubExpressError, githubExpressLocked, validExpressDefaults, validExpressOverride } from './github-express-policy.js';
import { normalizeDeployModeImages } from './deploy-mode-image.js';
import { compactEnvironmentAudit } from './environment-audit-retention.js';
import { isNoRestartUpdateMode } from './self-restart-wait.js';
import type {StorageBinding} from '../types.js';
import type { ProjectAgentKeyPermissions } from '../shared/project-agent-key.js';
import {profileStorageTargetKey,profileStorageBranchIdentity,profileStorageDeclarationDigest,type ProfileStorageTarget,type ProfileStorageBinding} from "./profile-storage-provision.js";
import {storageProvisionDigest,type StorageBirth} from './storage-provision.js';
import {profileStoragePlan,withRuntimeTmpfs,stableStorageVolumeName,type DeploymentStoragePlan,type StorageBirthRequirements} from './deployment-storage-plan.js';
import {validateBoundedStorageProof} from './bounded-storage-provider.js';
import {withWritableSourceLayer} from './source-workspace.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { cdsEventsBus } from './cds-events-bus.js';
import { identityChanged, identityRecord, importLegacyProjectSlug, projectIdentitySnapshot, type ProjectIdentityActor } from './project-identity-history.js';
import fs from 'node:fs';
import { worktreePathActivity } from './worktree-path-activity.js';
import { serviceRuntimeRefs } from './service-runtime.js';
import { customProbeTargetId } from './uptime-custom-monitor.js';
import type { ReleaseOrder } from '../domain/release-order.js';
import type {
  DbLedgerEntry,
  CdsState,
  SelfUpdateRecord,
  BranchEntry,
  BranchTombstone,
  BuildProfile,
  BuildProfileOverride,
  RoutingRule,
  OperationLog,
  ContainerLogArchiveEntry,
  InfraService,
  ExecutorNode,
  DataMigration,
  CdsPeer,
  Project,
  AgentKey,
  GlobalAgentKey,
  AgentKeyAccess,
  Principal,
  UserCredential,
  ProjectGrant,
  AccessRequest,
  AccessInboxItem,
  TaskAccessRequest,
  IdentityConnection,
  CustomEnvStore,
  ConfigSnapshot,
  DestructiveOperationLog,
  RemoteHost,
  ServiceDeployment,
  ServiceDeploymentLogEntry,
  CdsConnection,
  BugReportForwardingSettings,
  ReleaseTarget,
  ReleasePlan,
  UptimeCustomMonitor,
  ReleasePreflightRecord,
  ReleaseRun,
  ReleaseLogEntry,
  ResourceExternalAccessPolicy,
  ResourceCloneTask,
  AcceptanceReportMeta,
  ReportFolder,
  PeerNodeRecord,
  PeerPairingCode,
  ScheduledJob,
  ScheduledJobRun,
  ScheduledJobAction,
  DeploymentRun,
  PersistedDeploymentIntent,
  DeploymentVersion,
  ContainerTeardownTombstone,
  DeletedProjectWorktreeTombstone,
  ReplicaDbSnapshot,
  MonitorObservation,
  InfraMaintenanceJob,
  InfraMaintenanceJobKind,
} from '../types.js';
import { GLOBAL_ENV_SCOPE } from '../types.js';
import { mergeBranchProfiles, isValidExtraProfileId, assertBranchServiceIsolation } from './branch-extra-services.js';
import { MAX_OBSERVATIONS } from './uptime-custom-monitor.js'; // monitor-observation-import
import type { StateBackingStore, StateSaveHint } from '../infra/state-store/backing-store.js';
import { JsonStateBackingStore, MAX_STATE_BACKUPS as JSON_MAX_BACKUPS } from '../infra/state-store/json-backing-store.js';
import { sealToken, unsealToken, isSealedSecret } from '../infra/secret-seal.js';
import { pruneWebhookDeliveries, WEBHOOK_DELIVERY_GLOBAL_MAX } from './webhook-delivery-retention.js';
import { sanitizeProfileOverride, resolveEffectiveProfile } from './container.js';
import { activeImports, migratedProfile } from './legacy-data.js';
import { normalizeCacheHostPath, resolveCacheBase } from './cache-paths.js';
import { reportHasVideo, reportHasVideoAsync } from './report-video.js';
import { createReportObjectStore, type ReportObjectStore } from './report-object-store.js';
import { retireGeneratedCatalogCaches, mergeRetiredCatalogCaches } from './cache-catalog.js';
import { isLegacySelfCache } from './legacy-self-cache.js';
import { resolveDockerBridgeHost, resolveInfraPublishHosts } from './infra-publish.js';
import { getGithubAppWhitelistSettings, normalizeGitHubOwnerList } from './github-app-whitelist.js';
import { isGenericPreviewProjectSlug, repoNameFromGitRef, projectHistoricalSlugs, projectReservedIdentifiers } from './preview-slug.js';
import { projectBranchPreviewSlugs, projectBranchPublishedHosts } from './preview-entrypoints.js';
import {
  readActiveUpdate,
  writeActiveUpdate,
  clearActiveUpdate,
  appendLogLine as appendActiveUpdateLogLine,
  tickHeartbeat as tickActiveUpdateHeartbeat,
} from '../updater/active-update-store.js';
import { getAgentOperationContext } from './agent-operation-context.js';
import {
  appendDurationSample,
  computeDurationEstimate,
  DURATION_ESTIMATE_WINDOW,
  DURATION_SAMPLES_MAX,
} from './duration-samples.js';
import {
  appendBoundedReleaseLog,
  shouldPersistReleaseLog,
  RELEASE_LOG_FLUSH_INTERVAL_MS,
} from './release-log-buffer.js';
import {
  isSuccessfulReleaseRun,
  selectReleasePreflightsToPrune,
  selectReleaseRunsToPrune,
} from './release-retention.js';
import { credentialUsability, hasProjectKeyGrant, slideExpiry, PROJECT_CREDENTIAL_TTL_DAYS, USER_CREDENTIAL_TTL_DAYS } from './identity.js';
import { isHumanProjectGrantUpdatePending, recoverInterruptedHumanAccessUpdates, supportsHumanProjectGrant } from './human-project-access.js';
import { deriveInfraCredentialEnv } from './infra-credential-env.js';
import { resolveEnvTemplates, resolveCommandTemplate } from './compose-parser.js';
import { migrateLegacyDataMigrationCredentials } from './secure-database-cli.js';

const MAX_LOGS_PER_BRANCH = 10;
export const MAX_DEPLOYMENT_RUNS_PER_PROJECT = 50;
/* 定时任务运行记录：按任务各留 120 条（每 5 分钟的任务约 10 小时，日任务约 4 个月），
   全局 5000 条兜底防状态文件无限膨胀。 */
const SCHEDULED_JOB_RUNS_PER_JOB = 120;
const SCHEDULED_JOB_RUNS_GLOBAL_CAP = 5000;
/**
 * 单条运行记录里日志的字节上限。运行史整段嵌在 global 文档里，而日志长度是无界的
 * ——一次拉了一屏输出的命令动作就能顶掉几十条运行史的位置。
 */
const SCHEDULED_JOB_RUN_LOG_MAX_BYTES = 8 * 1024;
/**
 * 运行史这一段允许占的字节上限。条数上限管不住体积：5000 条 × 无界日志能把 global
 * 文档顶过 Mongo 的 16MiB 上限，而 global 文档写不进去时**整份控制面状态都停止落库**
 * ——不只是运行史丢，分支/项目的后续变更也丢（Codex #1471 P1）。
 * 条数与字节两道闸都要有：条数保证低频任务的历史不被高频任务挤掉，字节保证再离谱的
 * 日志也顶不破文档。
 */
const SCHEDULED_JOB_RUNS_MAX_BYTES = 4 * 1024 * 1024;

/** 按 UTF-8 字节截断，保留尾部（失败原因通常在末尾）。 */
function truncateLogTail(value: string | undefined, maxBytes: number): string | undefined {
  if (!value) return value;
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  const marker = '…（日志已截断，只保留末尾）\n';
  const keep = buf.subarray(buf.length - maxBytes).toString('utf8');
  return marker + keep.slice(keep.indexOf('\n') + 1);
}
/** 软上限：只约束没人引用的历史版本。在用版本超过它时允许暂时超出，引用解除后的下一次写入再收回。 */
const MAX_DEPLOYMENT_VERSIONS_PER_PROJECT = 100;
/** 容器日志黑匣子 per-branch 上限：条数与字节双闸，防止 state 无界膨胀
 *（JSON 模式每次 save 全量 stringify、mongo-split 每 tick structuredClone 都要背这份数据）。 */
const MAX_ARCHIVES_PER_BRANCH = 10;
const MAX_ARCHIVE_BYTES_PER_BRANCH = 2 * 1024 * 1024;
/** 分支删除后黑匣子的保留窗口：archiver 的产品语义是「容器删了日志还在」（事后取证），
 *  所以 removeBranch 不清归档；超过窗口的孤儿归档在启动时统一裁剪。 */
const ORPHAN_ARCHIVE_RETENTION_MS = 14 * 24 * 3600 * 1000;
const PORT_ALLOC_SCAN_SPAN = 40_000;
const PORT_ALLOC_STRIDE = 17;
/** Max rolling backups of state.json kept on disk. Re-exported from the backing store so existing callers keep working. */
const MAX_STATE_BACKUPS = JSON_MAX_BACKUPS;
const SYSTEM_PROJECT_ID = '__system__';

/**
 * save() 脏范围 hint：global = projects/branches/deploymentRuns/
 * deploymentVersions/selfUpdateHistory/webhookDeliveries/activityLogs 之外的
 * 所有 root 字段（releaseRuns / serviceDeployments / scheduledJobs 等都属于它）。
 * 只在「本方法确定只改了 global rest」的 mutator 上使用。
 */
const HINT_GLOBAL: StateSaveHint[] = [{ kind: 'global' }];
// 仅运行状态变化可复用已确认的验收报告、评审和配置快照，未知范围仍用 HINT_GLOBAL。
const HINT_RUNTIME: StateSaveHint[] = [{ kind: 'global', globalChange: 'runtime' }];
const HINT_ACCESS_TIMES: StateSaveHint[] = [{ kind: 'global', globalChange: 'accessTimes' }];
const HINT_SELF_UPDATE_HISTORY: StateSaveHint[] = [{ kind: 'selfUpdateHistory' }];

/**
 * 本 CDS 进程的代次。基础设施维护 job 的执行体只存在于进程内存里，所以「谁开的」
 * 只需要区分到进程——进程一换，上一代留下的 active 就是遗留，可以就地收敛。
 */
const INFRA_MAINTENANCE_OWNER_GENERATION = `gen_${crypto.randomBytes(8).toString('hex')}`;

/** 按「最新优先」裁剪一条分支的黑匣子列表：条数 ≤ MAX_ARCHIVES_PER_BRANCH 且累计字节 ≤ MAX_ARCHIVE_BYTES_PER_BRANCH。 */
function trimArchiveList(list: ContainerLogArchiveEntry[]): ContainerLogArchiveEntry[] {
  if (!Array.isArray(list) || list.length === 0) return list;
  const kept: ContainerLogArchiveEntry[] = [];
  let bytes = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    const size = typeof entry?.byteLength === 'number' ? entry.byteLength : Buffer.byteLength(entry?.logs || '', 'utf8');
    if (kept.length >= MAX_ARCHIVES_PER_BRANCH) break;
    if (kept.length > 0 && bytes + size > MAX_ARCHIVE_BYTES_PER_BRANCH) break;
    kept.push(entry);
    bytes += size;
  }
  kept.reverse();
  return kept.length === list.length ? list : kept;
}

function readGitOriginUrl(repoRoot?: string): string {
  if (!repoRoot) return '';
  try {
    const dotGit = path.join(repoRoot, '.git');
    let gitDir = dotGit;
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const marker = fs.readFileSync(dotGit, 'utf8').trim();
      const match = marker.match(/^gitdir:\s*(.+)$/i);
      if (!match) return '';
      gitDir = path.resolve(repoRoot, match[1]);
    }
    const config = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const lines = config.split(/\r?\n/);
    let inOrigin = false;
    for (const raw of lines) {
      const line = raw.trim();
      const section = line.match(/^\[remote\s+"([^"]+)"\]$/);
      if (section) {
        inOrigin = section[1] === 'origin';
        continue;
      }
      if (line.startsWith('[')) {
        inOrigin = false;
        continue;
      }
      if (!inOrigin) continue;
      const url = line.match(/^url\s*=\s*(.+)$/);
      if (url?.[1]) return url[1].trim();
    }
  } catch {
    return '';
  }
  return '';
}

function classifyInfraScope(service: Partial<InfraService>): 'project' | 'system' {
  if (service.scope === 'project' || service.scope === 'system') return service.scope;

  const id = (service.id || '').toLowerCase();
  const name = (service.name || '').toLowerCase();
  const containerName = (service.containerName || '').toLowerCase();

  const knownSystemInfra =
    id === 'cds-state-mongo' ||
    name === 'cds state mongodb' ||
    containerName === 'cds-infra-cds-state-mongo';

  return knownSystemInfra ? 'system' : 'project';
}

function isSystemInfraService(service: Partial<InfraService>): boolean {
  return classifyInfraScope(service) === 'system';
}

function isAgentRuntimeBuildProfile(profile: Partial<BuildProfile>): boolean {
  const env = profile.env || {};
  const text = [
    profile.id,
    profile.name,
    profile.dockerImage,
    ...Object.values(profile.deployModes ?? {}).map(mode => mode?.dockerImage),
    profile.workDir,
    profile.containerWorkDir,
    profile.command,
    ...Object.keys(env),
  ].filter(Boolean).join(' ').toLowerCase();

  if (!text.trim()) return false;
  if (text.includes('claude-agent-sdk-runtime')) return true;
  if (text.includes('claude-sidecar')) return true;
  if (text.includes('claude-sdk-sidecar')) return true;
  if ((env.SIDECAR_AGENT_ADAPTER || '').toLowerCase() === 'claude-agent-sdk') return true;
  return false;
}

/**
 * Phase 9 — Bugbot fix(PR #521 第四轮):TODO 占位符检测。
 * 必须与 cdscli `_REQUIRED_VALUE_MARKERS` 保持一致 — 否则 cdscli 把
 * "TODO: 请填写实际值" 注入 customEnv 后 deploy block 看到非空就放行。
 *
 * 命中任一 marker → 视为未填(同空字符串语义)。case-insensitive。
 */
const REQUIRED_VALUE_MARKERS = [
  'TODO',
  '<填写',
  '<your-',
  '<YOUR_',
  'REPLACE_ME',
  '请填写',
] as const;

function isPlaceholderValue(value: string): boolean {
  if (!value) return false;
  const upper = value.toUpperCase();
  return REQUIRED_VALUE_MARKERS.some((m) => upper.includes(m.toUpperCase()));
}

function emptyState(): CdsState {
  return {
    routingRules: [],
    buildProfiles: [],
    branches: {},
    nextPortIndex: 0,
    logs: {},
    deploymentRuns: {},
    deploymentIntents: {},
    deploymentVersions: {},
    containerLogArchives: {},
    defaultBranch: null,
    customEnv: { [GLOBAL_ENV_SCOPE]: {} } as CustomEnvStore,
    infraServices: [],
    scheduledJobs: [],
    scheduledJobRuns: [],
    releaseTargets: {},
    releasePlans: {},
    releaseRuns: {},
    releasePreflights: {},
    previewMode: 'multi',
    activityLogs: {},
    resourceExternalAccess: {},
    resourceCloneTasks: [],
    infraMaintenanceJobs: [],
    removedBranches: {},
  };
}

/**
 * In-place migration: pre-2026-04-18 state.json stored customEnv as a
 * flat `Record<string, string>`. The new shape is
 * `Record<string, Record<string, string>>` keyed by scope (reserved
 * `_global` + any projectId). This wraps the legacy flat object into
 * `{ _global: <old> }` on load so existing data keeps working without
 * touching the on-disk file until the next save.
 *
 * Detection rule: if ANY top-level value is a string (or anything
 * non-object), treat the whole thing as the legacy flat form. This
 * tolerates the odd `customEnv: null / undefined / ""` shapes seen
 * during development.
 */
function migrateCustomEnv(raw: unknown): CustomEnvStore {
  if (!raw || typeof raw !== 'object') {
    return { [GLOBAL_ENV_SCOPE]: {} };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const isLegacyFlat = entries.some(([, v]) => typeof v !== 'object' || v === null);
  if (isLegacyFlat) {
    const flat: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (typeof v === 'string') flat[k] = v;
    }
    // Log once per boot so operators grepping cds.log can confirm the
    // migration fired exactly once on first startup after upgrade.
    // eslint-disable-next-line no-console
    console.log(
      `[state] migrated legacy customEnv into _global scope (${Object.keys(flat).length} vars)`,
    );
    return { [GLOBAL_ENV_SCOPE]: flat };
  }
  // Already nested. Ensure _global exists so callers can rely on it.
  const out: CustomEnvStore = {};
  for (const [scope, vars] of entries) {
    const bucket: Record<string, string> = {};
    for (const [k, v] of Object.entries(vars as Record<string, unknown>)) {
      if (typeof v === 'string') bucket[k] = v;
    }
    out[scope] = bucket;
  }
  if (!out[GLOBAL_ENV_SCOPE]) out[GLOBAL_ENV_SCOPE] = {};
  return out;
}

/** removeProject 的级联清理清单（也是 onProjectRemoved 观察者收到的东西）。 */
export interface ProjectRemovalSummary {
  branches: string[];
  buildProfiles: string[];
  infraServices: string[];
  routingRules: string[];
  projectGrants: string[];
  dbLedgerEntries: string[];
  uptimeMonitors: string[];
}

const SELF_UPDATE_READY_WINDOW_MS = 5 * 60_000;

function validElapsed(ms: number | undefined): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0;
}

function noRestart(record: SelfUpdateRecord): boolean {
  return isNoRestartUpdateMode(record.updateMode) || ('noOp' in record && record.noOp === true);
}

/** 上线时间的读口径。旧记录的 totalElapsedMs 从 ts 起算，v2 已含 ts 之前的前段。 */
export function selfUpdateCompletionAt(record?: SelfUpdateRecord): string | undefined {
  if (!record || record.status !== 'success') return;
  const ts = Date.parse(record.ts);
  if (!Number.isFinite(ts)) return;
  if (noRestart(record)) return record.ts;
  if (record.timingVersion === 2) {
    if (record.readyAt && validElapsed(record.handoffMs) && ts + record.handoffMs === Date.parse(record.readyAt)
      && validElapsed(record.durationMs) && Date.parse(record.startedAt ?? '') + record.durationMs === ts
      && record.durationMs + record.handoffMs === record.totalElapsedMs) {
      return record.readyAt;
    }
    return;
  }
  if (record.timingVersion !== undefined || !validElapsed(record.totalElapsedMs)) return;
  const completed = new Date(ts + record.totalElapsedMs);
  return Number.isFinite(completed.getTime()) ? completed.toISOString() : undefined;
}

export class StateService {
  private state: CdsState = emptyState();

  /** One request only. Never migrate, seed or write back a partial state document.
   * Authentication can update advisory last-used timestamps on the detached objects. */
  static identityView(snapshot: Partial<CdsState>): StateService {
    const view = new StateService('identity-view', undefined, {
      kind: 'mongo-split', load: () => null, save: () => {},
    });
    Object.assign(view.state, snapshot);
    return view;
  }
  private readonly criticalDeploymentRunReferences = new Map<string, number>();
  private readonly filePath: string;
  private readonly repoRoot?: string;
  /** P3: the persistence seam. Mutable — setBackingStore() swaps it
   *  at runtime for the "switch storage mode" flow in the Settings
   *  panel (P4 Part 18 D.3). */
  private backingStore: StateBackingStore;
  isReportObjectStoreConfigured(): boolean { return this.reportObjects.isConfigured(); }

  /**
   * 验收报告正文的持久层（2026-09-10）。元数据在这个 state 里（跟着 backingStore
   * 进 Mongo），正文进对象存储——两半必须同一个持久等级，否则就是那批点不开的
   * 幽灵报告。未配置对象存储时它 isConfigured()=false，写入方如实标 storage='local'。
   */
  private reportObjects: ReportObjectStore = createReportObjectStore();
  private readonly reportWrites = new Map<string, Promise<void>>();
  private lastVideoDetectionFailure?: number;

  reportVideoDetectionFailedSince(since: number): boolean {
    return this.lastVideoDetectionFailure !== undefined && this.lastVideoDetectionFailure >= since;
  }

  isReportWritePending(id: string): boolean {
    return this.reportWrites.has(id);
  }
  /** Project slug derived from repoRoot directory name, used for cache isolation */
  readonly projectSlug: string;
  /**
   * 自上次落盘以来攒下的发布日志行数。任何一次 save() 都会把它们写出去，
   * 所以计数在 save() 里统一归零 —— 只在 appendReleaseRunLog 里减会漏算其他写路径，
   * 结果是明明刚落过盘还按「攒够 50 行」再落一次。
   */
  private pendingReleaseLogLines = 0;
  private lastReleaseLogSaveAtMs = 0;
  /**
   * 攒批的**兜底定时器**。没有它，1 秒阈值只在「又来一行日志」时才被求值 ——
   * 一串不足 50 行的输出之后命令转入静默（编译、等待远端），这几行就只在内存里，
   * 要等一次无关的 save 或 30 秒心跳才落盘；CDS 此刻被 kill 就丢掉排障最需要的那几行。
   * 注释里承诺了 1 秒，代码却从不调度 —— 这类「说了没做」比没承诺更糟（Codex P2）。
   * unref 掉：它绝不该让进程为了一次日志落盘而多活着。
   */
  private releaseLogFlushTimer: NodeJS.Timeout | null = null;

  private readonly projectRemovedListeners: Array<(summary: ProjectRemovalSummary) => void> = [];
  /** 删除中的内存缺席不是持久化成功；失败记录保持阻止回执归档。 */
  private readonly projectRemovalWrites = new Map<string, Promise<void> | undefined>();
  /** 分支删除时被级联清掉的自定义监控 id —— 运行态台账靠它同步抹除。 */
  private readonly orphanedMonitorListeners: Array<(monitorIds: string[]) => void> = [];

  constructor(filePath: string, repoRoot?: string, backingStore?: StateBackingStore) {
    this.filePath = filePath;
    this.repoRoot = repoRoot;
    // Derive project slug from repoRoot (e.g. /root/inernoro/prd_agent → prd-agent)
    const dirName = path.basename(repoRoot || path.dirname(path.dirname(filePath)));
    this.projectSlug = dirName.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'default';
    // Default backing store is the JSON implementation that preserves
    // the pre-P3 on-disk format (atomic write + rolling backups). P4
    // Part 18 Phase D allows injecting MongoStateBackingStore here
    // when CDS_STORAGE_MODE=mongo, and supports runtime swaps via
    // setBackingStore().
    this.backingStore = backingStore ?? new JsonStateBackingStore(filePath);
  }

  /**
   * 换掉报告正文的持久层。给测试用，也给「运行时配好凭据后热接上」留了口子——
   * 与 setBackingStore 同一种接缝：持久层是可换的，读写路径不该知道它是谁。
   */
  setReportObjectStore(store: ReportObjectStore): void {
    this.reportObjects = store;
  }

  /**
   * P4 Part 18 (D.3): swap the backing store at runtime. Used by the
   * "switch storage mode" flow in the Settings panel to go from
   * json → mongo without restarting CDS. The new backing store must
   * already be initialized (for mongo, init() must have resolved)
   * AND must contain the caller's current state — typically the
   * caller will do `newStore.seedIfEmpty(stateService.getState())`
   * before calling this, so the mongo write path has the up-to-date
   * snapshot.
   *
   * After this call every subsequent save() goes to the new store.
   * The old store is NOT closed here; callers are responsible for
   * tearing it down if needed (usually file-based stores just let
   * the fd go out of scope).
   */
  setBackingStore(next: StateBackingStore): void {
    this.backingStore = next;
  }

  /**
   * P4 Part 18 (D.3): expose the current backing store so the
   * Settings panel API can surface its `kind` tag and — when the
   * store is mongo — call flush() / isHealthy() without having to
   * import the concrete class here.
   */
  getBackingStore(): StateBackingStore {
    return this.backingStore;
  }

  /** Same root used to derive projectSlug, before runtime repository overrides. */
  getCacheRepoRoot(): string {
    return this.repoRoot || path.dirname(path.dirname(this.filePath));
  }

  getCacheBase(): string {
    return resolveCacheBase(this.projectSlug, this.repoRoot);
  }

  normalizeCacheHostPath(hostPath: string): string {
    return normalizeCacheHostPath(hostPath, this.getCacheBase());
  }

  static slugify(branch: string): string {
    return branch
      .replace(/[^a-zA-Z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .toLowerCase();
  }

  /**
   * These startup migrations only update configuration (including log archives),
   * project metadata and branches. Include all three: split snapshots are taken
   * at flush, after load has also removed stale queues and normalized defaults.
   * Deployment records, approvals, activity and delivery history are read-only
   * here. A migration that edits them must supply its own complete scope.
   */
  private saveStartupConfiguration(): void {
    this.save([{ kind: 'projects' }, { kind: 'branches' }, ...HINT_GLOBAL]);
  }

  load(): void {
    // P3: delegate to the backing store. JsonStateBackingStore preserves
    // the legacy file-I/O + .bak.* recovery semantics; Mongo/DualWrite
    // stores land in P3 Part 2/3.
    const loaded = this.backingStore.load();
    if (loaded) {
      this.state = loaded;
      for(const key of Object.keys(this.state.profileStoragePublications||{})){if(this.state.profileStorageBindings)delete this.state.profileStorageBindings[key];}
      for (const pending of Object.values(this.state.storageProvisionPublications || {})) {
        this.state.infraServices = this.state.infraServices.filter(service => service.id !== pending.service.id || service.projectId !== pending.service.projectId);
      }
      // Migrate older state files
      if (!this.state.logs) this.state.logs = {};
      if (!this.state.deploymentRuns) this.state.deploymentRuns = {};
      if (!this.state.deploymentVersions) this.state.deploymentVersions = {};
      if (!this.state.releaseTargets) this.state.releaseTargets = {};
      if (!this.state.releasePlans) this.state.releasePlans = {};
      if (!this.state.releaseRuns) this.state.releaseRuns = {};
      // 阶段三新增：存量状态里没有这个键，漏了这句所有预检读处都会 Object.values(undefined) 炸掉。
      if (!this.state.releasePreflights) this.state.releasePreflights = {};
      if (!this.state.containerLogArchives) this.state.containerLogArchives = {};
      if (!this.state.routingRules) this.state.routingRules = [];
      if (!this.state.buildProfiles) this.state.buildProfiles = [];
      if (this.state.defaultBranch === undefined) this.state.defaultBranch = null;
      // Shape migration: legacy flat Record<string,string> → scoped
      // { _global, <projectId> } store. Runs every load — idempotent when
      // the state is already nested. See migrateCustomEnv() in this file.
      this.state.customEnv = migrateCustomEnv(this.state.customEnv);
      if (!this.state.infraServices) this.state.infraServices = [];
      if (this.state.mirrorEnabled === undefined) this.state.mirrorEnabled = false;
      if (this.state.tabTitleEnabled === undefined) this.state.tabTitleEnabled = true;
      if (this.state.previewMode === undefined) this.state.previewMode = 'multi';
      if (!this.state.activityLogs) this.state.activityLogs = {};
      if (!this.state.executors) this.state.executors = {};
      if (!this.state.dataMigrations) this.state.dataMigrations = [];
      const legacyUpgrade = migrateLegacyDataMigrationCredentials(this.state.dataMigrations);
      if (legacyUpgrade.changed) {
        this.persistLegacyDataMigrationCredentialUpgrade();
      }
      if (legacyUpgrade.deferred.length > 0) {
        // 外因在前：说清是谁、少了什么、要不要紧、下一步做什么。
        // 推迟必须喊出来——不喊就是静默降级：管理员会以为凭据已经密封了。
        console.warn(
          `  [sealed-storage] 本实例还没有配置密封密钥（CDS_SECRET_KEY），` +
            `${legacyUpgrade.deferred.length} 个数据迁移任务里的旧明文凭据暂时保持原样：` +
            `${legacyUpgrade.deferred.join('、')}。` +
            `这不是故障，服务照常启动；请用管理员身份调用 POST /cds-system/sealed-storage/initialize ` +
            `装上密钥并重启，届时这些凭据会自动完成脱敏与密封。`,
        );
      }
      if (!this.state.resourceExternalAccess) this.state.resourceExternalAccess = {};
      if (!this.state.resourceCloneTasks) this.state.resourceCloneTasks = [];
      if (!this.state.infraMaintenanceJobs) this.state.infraMaintenanceJobs = [];
      if (!this.state.acceptanceReports) this.state.acceptanceReports = [];
      if (!this.state.cdsPeers) this.state.cdsPeers = [];
      if (!this.state.scheduledJobs) this.state.scheduledJobs = [];
      if (!this.state.scheduledJobRuns) this.state.scheduledJobRuns = [];
      if (!this.state.projects) this.state.projects = [];
      // 必须早于其他会触发保存的迁移，否则超限的项目文档会让那些保存一并失败。
      this.compactEnvChangeLogsOnLoad();
      // Retire proven historical compiler-cache declarations without touching physical storage.
      this.migrateCacheMounts();
      // Migrate: ensure deployModes field exists on profiles (no-op if already present)
      this.migrateDeployModes();
      // Migrate: ensure at least one "legacy default" project exists to
      // wrap all pre-P4 data. See migrateProjects() for the rules.
      this.migrateProjects();
      // Migrate: tag every pre-P4 branch/profile/infra/routing entry with
      // the legacy default projectId. See migrateProjectScoping().
      this.migrateProjectScoping();
      this.pruneOrphanedPreviewAddresses();
      let identityBaselineAdded = false;
      for (const project of this.state.projects) {
        if (!project.identityHistory?.length) {
          project.identityHistory = [identityRecord(project, 'baseline', { actor: 'system:history-baseline' })];
          identityBaselineAdded = true;
        }
      }
      if (identityBaselineAdded) this.saveStartupConfiguration();
      this.migrateProjectSlugs();
      // PR_A: 把旧的 4 个全局字段 seed 到所有项目（首次启动只跑一遍，
      // 已经有项目级值的字段会被跳过）。详见方法顶部注释。
      this.migrateGlobalsToProjects();
      // Fresh installs on older builds may already have an empty legacy
      // `default` placeholder. It carries no user data and should not keep
      // showing the migration banner forever.
      this.dropEmptyLegacyDefaultProject();
      // Week 4.9: 多项目网络隔离 — 给 dockerNetwork 字段缺失的旧项目
      // backfill `cds-proj-<id>`,这样下次 deploy 立刻进入项目级隔离。
      // legacy default project 不动（保留 undefined 走 config 兜底）,
      // 否则会让线上的所有 pre-P4 容器跟当前 docker network 失联。
      this.migrateProjectDockerNetworks();
      // 2026-06-18: 旧版 /stop 路由把所有停止都硬编码成 user。
      // 如果 activity log 已经能证明触发源是 webhook / AI / 系统，则修正
      // lastStopSource，避免卡片统计继续把系统清理误报成用户操作。
      this.migrateLegacyStopAttribution();
      // Normalize before the branch creation and webhook paths copy persisted defaults.
      // This does not rewrite any deployed service or its previous receipt.
      for (const project of this.state.projects || []) this.normalizeLockedDefaults(project);
      // 2026-07-09: 黑匣子归档历史上无任何上限（对比 logs 有 MAX_LOGS_PER_BRANCH），
      // 且分支删除后永久留在 state 里。启动时统一裁剪：存量按 per-branch 上限收敛，
      // 已删分支的孤儿归档超过保留窗口后移除。
      this.trimContainerLogArchivesOnLoad();
      // 2026-07-09: buildQueue 是构建并发闸的瞬态排队快照（内存队列），CDS 重启后
      // 必然过期——清残留，否则分支卡会永远显示「排队中」。
      for (const branch of Object.values(this.state.branches)) {
        if (branch.buildQueue) branch.buildQueue = undefined;
      }
    } else {
      this.state = emptyState();
      // Fresh installs start with zero projects. The project-list empty
      // state is the correct first-run UX; `default` is reserved strictly
      // for real pre-project legacy data.
      this.migrateProjects();
      // (nothing to scope on a fresh install — collections are empty)
    }
    recoverInterruptedHumanAccessUpdates(this);
  }

  /**
   * Plaintext migration passwords existed in state before sealed storage was
   * introduced. JSON mode rewrites the primary file and every readable rolling
   * backup synchronously before load returns, closing the crash window where a
   * restarted CDS could continue to expose the old credential on disk. Other
   * backends use the normal save/flush path; index.ts flushes startup migrations
   * before the HTTP server is created.
   */
  private persistLegacyDataMigrationCredentialUpgrade(): void {
    if (this.backingStore.kind !== 'json') {
      this.save();
      return;
    }

    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    const backupPaths = fs.existsSync(dir)
      ? fs.readdirSync(dir)
        .filter((name) => name.startsWith(`${base}.bak.`))
        .map((name) => path.join(dir, name))
      : [];
    // 备份排在主文件之前，顺序是这件事的全部要害：本方法只在「主文件报告发生了变化」
    // 时才被调用。先写主文件的话，崩在中途 = 主文件已密封、备份仍是明文，而重启时主文件
    // 不再报 change，这些备份就永远不会被重扫，明文永久留在盘上。倒过来写，崩溃只会让
    // 主文件仍是明文，下次启动照样检测得到、照样重跑一遍——中断可续。
    const snapshots: Array<{ file: string; state: CdsState }> = [];
    for (const backupPath of backupPaths) {
      try {
        const backupState = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as CdsState;
        if (!backupState.dataMigrations) backupState.dataMigrations = [];
        migrateLegacyDataMigrationCredentials(backupState.dataMigrations);
        snapshots.push({ file: backupPath, state: backupState });
      } catch (error) {
        throw new Error(`旧版数据迁移凭据备份无法安全升级：${path.basename(backupPath)}: ${(error as Error).message}`);
      }
    }
    snapshots.push({ file: this.filePath, state: this.state });

    for (const snapshot of snapshots) {
      fs.mkdirSync(path.dirname(snapshot.file), { recursive: true });
      const temp = `${snapshot.file}.credential-upgrade.${process.pid}`;
      let fd: number | undefined;
      try {
        fd = fs.openSync(temp, 'w', 0o600);
        fs.writeFileSync(fd, JSON.stringify(snapshot.state, null, 2));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temp, snapshot.file);
        fs.chmodSync(snapshot.file, 0o600);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        try { fs.unlinkSync(temp); } catch { /* already renamed */ }
      }
    }
    this.save();
  }

  private hasLegacyDefaultPayload(): boolean {
    const hasDefaultBranch = Boolean(this.state.defaultBranch);
    const hasBranches = Object.values(this.state.branches || {}).some(
      (b) => (b.projectId || 'default') === 'default',
    );
    const hasProfiles = (this.state.buildProfiles || []).some(
      (p) => (p.projectId || 'default') === 'default',
    );
    const hasInfra = (this.state.infraServices || []).some(
      (s) => (s.projectId || 'default') === 'default',
    );
    const hasRules = (this.state.routingRules || []).some(
      (r) => (r.projectId || 'default') === 'default',
    );
    const rawEnv = this.state.customEnv || {};
    const hasDefaultEnv = Object.keys(rawEnv.default || {}).length > 0;
    return hasDefaultBranch || hasBranches || hasProfiles || hasInfra || hasRules || hasDefaultEnv;
  }

  /** Retire proven legacy compiler-cache declarations as metadata only.
   * Do not regenerate host bindings or move/delete the original cache bytes. */
  private migrateCacheMounts(): void {
    let changed = false;
    if (!this.state.buildProfiles.some(p => p.cacheMounts?.length)) return;
    const cacheBase = this.getCacheBase();
    // Old controllers fell back to the repo when /data was read-only. The
    // current cache base may have changed since then. Never match by suffix.
    const roots = [cacheBase];
    if (this.repoRoot) roots.push(path.resolve(this.repoRoot, '.cds-cache', this.projectSlug));
    for (const profile of this.state.buildProfiles) {
      if (!profile.cacheMounts?.length) continue;
      const result = isLegacySelfCache(profile, this.getProject(profile.projectId), roots)
        ? { kept: [], retired: profile.cacheMounts }
        : retireGeneratedCatalogCaches(profile.dockerImage, cacheBase, profile.cacheMounts);
      if (!result.retired.length) continue;
      // A private volume can be pending even before any branch has a runtime.
      // Its original declaration digest must survive a restart unchanged.
      const owns = (target: { projectId: string; serviceId: string }) =>
        target.projectId === profile.projectId && target.serviceId === profile.id;
      if (profile.cacheMounts.some(m => m.storage !== undefined)
        || Object.values(this.state.storageBirths || {}).some(row => owns(row.binding))
        || [...this.profileStorageDrafts.values()].some(row => owns(row.target))
        || Object.values(this.state.profileStorageBindings || {}).some(row => owns(row.target))
        || Object.values(this.state.profileStoragePublications || {}).some(row => owns(row.binding.target))) continue;
      profile.cacheMounts = result.kept;
      profile.retiredCatalogCacheMounts = mergeRetiredCatalogCaches(profile.retiredCatalogCacheMounts || [], result.retired);
      changed = true;
    }
    if (changed) this.saveStartupConfiguration();
  }

  /**
   * Ensure deployModes/activeDeployMode fields exist on profiles loaded from older state files.
   * No data change needed — just ensures the fields are recognized as valid.
   */
  private migrateDeployModes(): void {
    // No-op: TypeScript's optional fields handle missing deployModes gracefully.
    // This method exists as a migration hook in case future versions need to
    // transform deploy mode data (e.g., rename keys, merge formats).
  }

  private migrateLegacyStopAttribution(): void {
    const branches = Object.values(this.state.branches || {});
    if (branches.length === 0 || !this.state.activityLogs) return;
    let changed = false;
    for (const branch of branches) {
      if (branch.lastStopSource !== 'user') continue;
      if (branch.lastStopReason && branch.lastStopReason !== '用户手动停止') continue;
      const projectId = branch.projectId || 'default';
      const logs = this.state.activityLogs[projectId] || [];
      const lastStoppedMs = branch.lastStoppedAt ? Date.parse(branch.lastStoppedAt) : Number.NaN;
      const stopLog = [...logs]
        .reverse()
        .find((log) => {
          if (log.type !== 'stop' || log.branchId !== branch.id) return false;
          if (!Number.isFinite(lastStoppedMs)) return true;
          const logMs = Date.parse(log.at);
          return Number.isFinite(logMs) ? logMs <= lastStoppedMs + 5_000 : true;
        });
      if (!stopLog?.actor) continue;
      const actor = stopLog.actor.toLowerCase();
      if (actor === 'system:webhook') {
        branch.lastStopSource = 'webhook';
        branch.lastStopReason = 'GitHub webhook 触发停止';
      } else if (actor === 'system:scheduler') {
        branch.lastStopSource = 'scheduler';
        branch.lastStopReason = '调度器触发停止';
      } else if (actor === 'system:auto-lifecycle') {
        branch.lastStopSource = 'cds';
        branch.lastStopReason = 'CDS 生命周期策略触发停止';
      } else if (actor === 'system:janitor' || actor === 'system:system') {
        branch.lastStopSource = 'system';
        branch.lastStopReason = actor === 'system:janitor' ? 'Janitor 过期清理触发停止' : '系统触发停止';
      } else if (actor === 'ai' || actor.startsWith('ai:')) {
        branch.lastStopSource = 'ai';
        branch.lastStopReason = 'AI Agent 调用停止';
      } else {
        continue;
      }
      changed = true;
    }
    if (changed) this.saveStartupConfiguration();
  }

  /**
   * 2026-07-09 存量裁剪：黑匣子归档 per-branch 上限 + 孤儿归档保留窗口。
   * removeBranch 有意不清 containerLogArchives（archiver 的语义是「容器删了
   * 日志还在」，供事后取证）——无界增长由这里兜底：分支已不存在且最新一条
   * 归档超过 ORPHAN_ARCHIVE_RETENTION_MS 的，整个 key 移除；其余按
   * trimArchiveList 收敛。孤儿 logs key（appendLog 已有 10 条上限）随
   * 归档同窗口清理，避免几百个已删分支的键无限挂在 state 上。
   */
  private trimContainerLogArchivesOnLoad(): void {
    const archives = this.state.containerLogArchives;
    if (!archives) return;
    const now = Date.now();
    let changed = false;
    for (const [branchId, list] of Object.entries(archives)) {
      const branchExists = Boolean(this.state.branches[branchId]);
      if (!branchExists) {
        const newestAt = (list || []).reduce((max, e) => {
          const t = Date.parse(e?.capturedAt || '');
          return Number.isFinite(t) && t > max ? t : max;
        }, 0);
        if (newestAt === 0 || now - newestAt > ORPHAN_ARCHIVE_RETENTION_MS) {
          delete archives[branchId];
          if (this.state.logs[branchId]) delete this.state.logs[branchId];
          changed = true;
          continue;
        }
      }
      const trimmed = trimArchiveList(list || []);
      if (trimmed !== list) {
        archives[branchId] = trimmed;
        changed = true;
      }
    }
    if (changed) this.saveStartupConfiguration();
  }

  /**
   * P4 Part 1 migration: ensure at least one Project exists.
   *
   * CDS v3.2 had no concept of projects — state.json was implicitly
   * single-tenant. v4 introduces multi-project support, but we never
   * want to drop pre-existing data during upgrade. So on first load
   * after the upgrade, we create a "legacy default" project that
   * wraps everything and mark it with legacyFlag=true.
   *
   * The legacy project derives its name/slug from StateService.projectSlug
   * so multi-CDS deployments with different repoRoot directories don't
   * accidentally share a project name. If projects already exist (either
   * from a prior migration run or because Part 2 let the user create
   * them), this method is a no-op.
   *
   * Real project CRUD arrives in P4 Part 2, which will replace the
   * hardcoded 'default' id with proper UUIDs.
   */
  private migrateProjects(): void {
    if (!this.state.projects) this.state.projects = [];
    if (this.state.projects.length > 0) return;
    if (!this.hasLegacyDefaultPayload()) return;

    const now = new Date().toISOString();
    this.state.projects.push({
      id: 'default',
      slug: this.projectSlug,
      name: this.projectSlug,
      description: '默认项目 — 由 P4 Part 1 迁移自动创建，包含所有 v3.2 时期的分支和配置',
      kind: 'git',
      legacyFlag: true,
      createdAt: now,
      updatedAt: now,
    });
    this.saveStartupConfiguration();
  }

  private dropEmptyLegacyDefaultProject(): void {
    if (!this.state.projects?.length) return;
    if (this.hasLegacyDefaultPayload()) return;

    const before = this.state.projects.length;
    let changed = false;
    this.state.projects = this.state.projects.filter(
      (project) => !(project.id === 'default' && project.legacyFlag === true),
    );
    if (this.state.projects.length !== before) changed = true;
    if (this.state.customEnv?.default && Object.keys(this.state.customEnv.default).length === 0) {
      delete this.state.customEnv.default;
      changed = true;
    }
    if (changed) {
      this.saveStartupConfiguration();
    }
  }

  private migrateProjectSlugs(): void {
    const projects = this.state.projects || [];
    const changes = projects.map((project) => {
      // aliasSlug 仅在旧状态导入边界读取，迁移后从对象中物理删除。
      const oldAlias = (project as Project & { aliasSlug?: string }).aliasSlug;
      const candidate = oldAlias?.trim().toLowerCase() ||
        (project.legacyFlag && isGenericPreviewProjectSlug(project.slug)
          ? repoNameFromGitRef(project.gitRepoUrl) || repoNameFromGitRef(project.githubRepoFullName) || repoNameFromGitRef(readGitOriginUrl(this.repoRoot))
          : '') || project.slug;
      const resolved = !oldAlias && projects.some((other) => other.id !== project.id && projectReservedIdentifiers(other).includes(candidate)) ? project.slug : candidate;
      return { project, candidate: resolved, hadAlias: Object.hasOwn(project, 'aliasSlug') };
    });
    // 先校验整批，冲突时不覆盖任何项目，保留原状态供原版本恢复。
    for (const { project, candidate } of changes) {
      if (candidate === project.slug) continue;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(candidate)) {
        throw new Error(`项目「${project.name}」的旧标识格式无效，迁移未执行。请先在原版本修正。`);
      }
      if (changes.some((other) => other.project.id !== project.id &&
          (other.candidate === candidate || projectReservedIdentifiers(other.project).includes(candidate)))) {
        throw new Error(`项目「${project.name}」的 slug「${candidate}」冲突，迁移未执行。请先在原版本修改冲突标识。`);
      }
    }
    let changed = false;
    for (const { project, candidate, hadAlias } of changes) {
      if (candidate !== project.slug || hadAlias) {
        const before = projectIdentitySnapshot(project);
        project.slug = candidate;
        delete (project as Project & { aliasSlug?: string }).aliasSlug;
        project.identityHistory!.push(identityRecord(project, 'migrated', { actor: 'system:single-project-slug' }, before));
        project.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) this.saveStartupConfiguration();
  }

  /**
   * P4 Part 3a migration: stamp every existing branch / build profile /
   * infra service / routing rule with the legacy default projectId
   * ('default') so that consumers can filter by project without
   * special-casing pre-P4 data.
   *
   * Idempotent: entries already carrying a projectId are left alone.
   * This lets the migration run safely on every boot, even after
   * P4 Part 2 users start creating non-legacy projects (their entries
   * will already have projectId set by the route that creates them).
   *
   * Invariant enforced after this runs: every branch / profile / infra /
   * rule has a non-empty projectId. Part 3b can then rely on that
   * invariant to add projectId filter middleware without null checks.
   */
  private migrateProjectScoping(): void {
    // PR_B.1: 从 hardcoded 'default' 改为 actual legacy project id。
    // 历史上 migrateProjects() 用 'default' 作 id, 但 P4 Part 2 的项目 CRUD
    // 允许 rename project id (e.g. 'default' → 'legacy'),老分支会变成孤儿引用。
    const fallbackProject = this.resolveOrphanFallbackProject();
    const fallbackId = fallbackProject?.id ?? 'default';
    const knownProjectIds = new Set((this.state.projects || []).map((p) => p.id));
    let changed = false;

    const ensureProjectId = (entry: { projectId?: string | null }): boolean => {
      // 缺失 → 兜底
      if (!entry.projectId) {
        entry.projectId = fallbackId;
        return true;
      }
      // 仅在 projectId 字面值是 'default' 但 'default' 项目不存在时回收。
      // 这是 noroenrn.com 真实场景（legacy 项目曾叫 default, 后来被 rename
      // 为 legacy, 老分支留着 projectId='default' 成孤儿）。其它任意 id
      // （比如用户自己建的 'custom-1'）即便指向不存在项目也保留原值，
      // 不做激进 retarget — 单测 state-project-scoping 明确约定这个语义。
      if (
        entry.projectId === 'default' &&
        !knownProjectIds.has('default') &&
        fallbackProject &&
        fallbackProject.id !== 'default'
      ) {
        entry.projectId = fallbackId;
        return true;
      }
      return false;
    };

    for (const branch of Object.values(this.state.branches || {})) {
      if (ensureProjectId(branch)) changed = true;
    }
    for (const profile of this.state.buildProfiles || []) {
      if (ensureProjectId(profile)) changed = true;
    }
    for (const infra of this.state.infraServices || []) {
      const scope = classifyInfraScope(infra);
      if (infra.scope !== scope) {
        infra.scope = scope;
        changed = true;
      }
      if (scope === 'system') {
        if (infra.projectId !== SYSTEM_PROJECT_ID) {
          infra.projectId = SYSTEM_PROJECT_ID;
          changed = true;
        }
        continue;
      }
      if (ensureProjectId(infra)) changed = true;
    }
    for (const rule of this.state.routingRules || []) {
      if (ensureProjectId(rule)) changed = true;
    }

    if (changed) this.saveStartupConfiguration();
  }

  /**
   * Week 4.9 多项目网络隔离 backfill：
   * 给 `dockerNetwork` 字段缺失的非 legacy 项目补上 `cds-proj-<id>`。
   *
   * **legacy default 项目不 backfill**：它包了所有 pre-P4 / 共享网络的
   * 老分支和老基础设施容器,这些容器已经在 config.dockerNetwork（默认
   * `cds-network`）上跑着,如果给 legacy 项目硬塞 `cds-proj-default` 之类
   * 的新名字,下次 ContainerService.runService 会跑去新 network 上,跟
   * 现有容器（在共享网络的 mongodb / redis 等）失联,直接 503。
   *
   * Idempotent：每次启动都跑,但已有 dockerNetwork 字段的项目跳过；
   * legacyFlag === true 的项目永远跳过。
   */
  private migrateProjectDockerNetworks(): void {
    if (!this.state.projects?.length) return;
    let changed = false;
    for (const project of this.state.projects) {
      if (project.legacyFlag === true) continue;
      if (project.dockerNetwork) continue;
      project.dockerNetwork = `cds-proj-${project.id}`;
      changed = true;
    }
    if (changed) this.saveStartupConfiguration();
  }

  /**
   * PR_A: Seed legacy 全局字段（defaultBranch /
   * previewMode / commentTemplate）到每个 Project 的对应位。每次启动都跑，
   * 但只对 "项目还没设这个字段" 的情况下行动 —— 已经迁过的字段不会被覆盖，
   * 用户 PR_A.6 后在新 settings UI 改的值也不会被旧 state 覆盖回去。
   *
   * 复制规则：
   *  - customEnv: 不再复制。`_global` 是控制面作用域，项目环境必须显式配置；
   *    旧版把整个 bucket 扇出到所有项目会造成数据库/队列/第三方配置串项目。
   *  - defaultBranch: 仅当 legacy 默认分支属于该项目时才 seed
   *  - previewMode: 全局值复制给每个项目（用户偏好类，复制无副作用）
   *  - commentTemplate: 同上
   */
  private migrateGlobalsToProjects(): void {
    const projects = this.state.projects || [];
    if (projects.length === 0) return;
    const legacyDefault = this.state.defaultBranch ?? null;
    const legacyDefaultBranch = legacyDefault
      ? (this.state.branches || {})[legacyDefault]
      : undefined;
    const legacyPreview = this.state.previewMode;
    const legacyCommentTemplate = this.state.commentTemplate;

    let changed = false;
    const nowIso = new Date().toISOString();
    for (const project of projects) {
      // defaultBranch: 仅当 legacy 默认分支属于该项目，避免把 A 项目的分支
      // 错误地登记到 B 项目里。
      if (
        project.defaultBranch === undefined &&
        legacyDefault &&
        legacyDefaultBranch?.projectId === project.id
      ) {
        project.defaultBranch = legacyDefault;
        project.updatedAt = nowIso;
        changed = true;
      }
      if (project.previewMode === undefined && legacyPreview) {
        project.previewMode = legacyPreview;
        project.updatedAt = nowIso;
        changed = true;
      }
      if (project.commentTemplate === undefined && legacyCommentTemplate) {
        project.commentTemplate = { ...legacyCommentTemplate };
        project.updatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) this.saveStartupConfiguration();
  }

  /** Listeners notified after every save() */
  private onSaveListeners: Array<() => void> = [];

  private storageProvisionDrafts = new Map<string,{service:InfraService;names:string[];operationId:string}>();
  private committingStorageProvisions = new Set<string>();

  /** Register a callback that fires after each save() */
  onSave(fn: () => void): void {
    this.onSaveListeners.push(fn);
  }

  /**
   * Atomic state write with rolling backup.
   *
   * Flow (crash-safe):
   *   1. Serialize state to JSON
   *   2. Write to `state.json.tmp`
   *   3. fsync the temp file (persist bytes to disk, not just page cache)
   *   4. Rename tmp → state.json (POSIX atomic)
   *   5. Copy previous state.json → state.json.bak.<timestamp>
   *   6. Prune backups to keep only the most recent MAX_STATE_BACKUPS
   *
   * On failure of step 2/3/4, state.json is untouched. Step 5/6 failures
   * are logged but do not propagate — the main write already succeeded.
   *
   * See doc/design.cds.resilience.md §5.
   */
  save(hints?: StateSaveHint[]): void {
    // P3: delegate physical persistence to the backing store. The atomic
    // write + .bak.* rotation semantics that used to live inline now live
    // in JsonStateBackingStore.save(); swapping to MongoStateBackingStore
    // in P3 Part 2 keeps this code path untouched.
    //
    // hints（2026-07-21 增量快照）：mutator 确定本次只改了哪块 state 时传入，
    // mongo-split 后端据此只克隆/diff 被点名的实体。**hint 必须完整覆盖本次
    // save 前的全部变更**，拿不准就不传（退化为全量快照，永远安全）。
    // 未到日志批次阈值的发布尾部仍在内存；一次实体级保存不能把它误当已落盘。
    const hasDrafts = this.profileStorageDrafts.size > 0 || this.storageProvisionDrafts.size > 0;
    // 正在提交的存储声明须和其他变更一起保存，即使本次仅更新访问时间。
    let completeHints = hints;
    if (hints?.length && hasDrafts) completeHints = [...hints, ...HINT_GLOBAL];
    else if (hints?.length && this.pendingReleaseLogLines > 0) completeHints = [...hints, ...HINT_RUNTIME];
    let snapshot = this.state;
    if (this.storageProvisionDrafts.size) {
      const publications = {...snapshot.storageProvisionPublications}, births = {...snapshot.storageBirths};
      const infra = [...snapshot.infraServices];
      for (const [key,pending] of this.storageProvisionDrafts) {
        if (this.committingStorageProvisions.has(key)) {
          infra.push(structuredClone(pending.service)); delete publications[key];
          for (const name of pending.names) { const row = births[name]; births[name] = {...row,seq:row.seq+1,stage:'published',updatedAt:new Date().toISOString()}; }
        } else publications[key] = structuredClone(pending);
      }
      snapshot = {...snapshot,storageBirths:births,storageProvisionPublications:publications,infraServices:infra};
    }
if(this.profileStorageDrafts.size){
 const bindings={...snapshot.profileStorageBindings},publications={...snapshot.profileStoragePublications},births={...snapshot.storageBirths};
 for(const [key,row] of this.profileStorageDrafts){
  if(this.committingProfileStorage.has(key)){
   bindings[key]=structuredClone(row);delete publications[key];
   for(const name of row.names){const birth=births[name];if(!birth||birth.stage!=='confirmed')throw new Error('storage_provision_unconfirmed');births[name]={...birth,seq:birth.seq+1,stage:'published',updatedAt:new Date().toISOString()};}
  }else publications[key]={binding:structuredClone(row)};
 }
 snapshot={...snapshot,profileStorageBindings:bindings,profileStoragePublications:publications,storageBirths:births};
}

    this.backingStore.save(snapshot, completeHints);
    // 这一次物理写已经把内存里攒着的发布日志一并带出去了，攒批计数必须在这里归零。
    this.pendingReleaseLogLines = 0;

    // Notify listeners (this is *not* part of the backing store contract
    // because listeners are a StateService concern — they run after
    // logical state changes, not every physical write).
    for (const fn of this.onSaveListeners) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  /** No argument waits for all owners. A project also waits for shared
   * settings. null is reserved for changes to shared state alone. */
  async flush(projectId?: string | null): Promise<void> {
    this.flushPendingReleaseLogs();
    const maybeFlush = (this.backingStore as { flush?: (projectId?: string | null) => Promise<void> }).flush;
    if (typeof maybeFlush === 'function') {
      await maybeFlush.call(this.backingStore, projectId);
    }
  }

  async flushDeploymentRun(id: string): Promise<void> {
    this.criticalDeploymentRunReferences.set(id, (this.criticalDeploymentRunReferences.get(id) || 0) + 1);
    try {
      if (this.backingStore.flushDeploymentRun) await this.backingStore.flushDeploymentRun(id);
      else await this.flush();
    } finally {
      const remaining = (this.criticalDeploymentRunReferences.get(id) || 1) - 1;
      if (remaining) this.criticalDeploymentRunReferences.set(id, remaining);
      else this.criticalDeploymentRunReferences.delete(id);
    }
  }

  getState(): Readonly<CdsState> {
    return this.state;
  }


  /** Upgrade/default boot selects one stable storage owner, never a new owner over old births. */
  async ensureStorageInstanceId(configured?: string): Promise<string> {
    const previous = this.state.storageInstanceId;
    const historical: Array<string | undefined> = Object.values(this.state.storageBirths || {}).map(row => row.binding?.instanceId);
    const collect = (mounts?: readonly {storage?: {instanceId?: string}}[]) => {
      for (const mount of mounts || []) if (mount.storage !== undefined) historical.push(mount.storage?.instanceId);
    };
    for (const service of this.state.infraServices || []) collect(service.volumes);
    for (const row of Object.values(this.state.storageProvisionPublications || {})) collect(row.service.volumes);
    for (const row of this.storageProvisionDrafts.values()) collect(row.service.volumes);
    for (const profile of this.state.buildProfiles || []) collect(profile.cacheMounts);
    for (const branch of Object.values(this.state.branches || {})) {
      for (const profile of Object.values(branch.profileOverrides || {})) collect((profile as Partial<BuildProfile>).cacheMounts);
      for (const profile of branch.extraProfiles || []) collect(profile.cacheMounts);
    }
    for (const row of Object.values(this.state.profileStorageBindings || {})) collect(row.mounts);
    for (const row of Object.values(this.state.profileStoragePublications || {})) collect(row.binding.mounts);
    for (const row of this.profileStorageDrafts.values()) collect(row.mounts);
    const known = [configured, previous, ...historical].filter(value => value !== undefined);
    if (known.some(value => typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))
        || new Set(known).size > 1 || historical.some(value => value === undefined)) {
      throw new Error('storage_instance_identity_unconfirmed');
    }
    const selected = configured ?? previous ?? historical[0] ?? crypto.randomUUID().replace(/-/g, '');
    this.state.storageInstanceId = selected;
    // Retry the same identity after a synchronous save failure; RAM alone is never an ACK.
    this.save(HINT_GLOBAL);
    // An unknown/failed ACK prevents startup, so no allocator can use an unconfirmed owner.
    await this.flush(null);
    return selected;
  }

  private profileStorageDrafts = new Map<string, ProfileStorageBinding>();
  private committingProfileStorage = new Set<string>();
  getProfileStorageDeclaration(target: ProfileStorageTarget): {
      branchIdentity: string;
      declarationDigest: string;
  } | undefined {
      const branch = this.getBranch(target.branchId);
      if (!branch || (branch.projectId || 'default') !== target.projectId || !this.getProject(target.projectId))
          return;
      // Retiring a service changes the runnable plan only. Keep its storage identity auditable.
      const raw = mergeBranchProfiles(this.getBuildProfilesForProject(target.projectId),
          branch.retiredExtraCount ? { ...branch, retiredExtraCount: undefined, retiredExtraDigest: undefined } : branch).find(p => p.id === target.serviceId);
      if (!raw || raw.projectId !== target.projectId)
          return;
      const effective = resolveEffectiveProfile(raw, branch);
      return { branchIdentity: profileStorageBranchIdentity(branch), declarationDigest: profileStorageDeclarationDigest(effective) };
  }
  assertFreshProfileStorageTarget(target: ProfileStorageTarget): void {
      const branch = this.getBranch(target.branchId);
      // First creation only. Existing, pending, failed or retained runtime identities are not "fresh".
      if (activeImports(this.state.storageInstanceId).some(({owner:o}) => o.projectId === target.projectId
        && o.serviceId === target.serviceId && (!o.branchId || o.branchId === target.branchId))) throw Error('storage_provision_unconfirmed');
      if (!branch || retiredExtraIds(branch).includes(target.serviceId) || branch.services[target.serviceId] || this.state.profileStorageBindings?.[profileStorageTargetKey(target)])
          throw new Error('storage_provision_unconfirmed');
  }
  getProfileStorageBirths(target: ProfileStorageTarget): StorageBirth[] {
      return Object.values(this.state.storageBirths || {}).filter(r => r.binding.scope === 'branch-private' && r.binding.projectId === target.projectId && r.binding.branchId === target.branchId && r.binding.serviceId === target.serviceId).map(r => structuredClone(r));
  }
  getProfileStorageBinding(target: ProfileStorageTarget): ProfileStorageBinding | undefined {
      const key = profileStorageTargetKey(target);
      if (this.profileStorageDrafts.has(key) || this.state.profileStoragePublications?.[key])
          throw new Error('storage_provision_unconfirmed');
      const row = this.state.profileStorageBindings?.[key];
      return row && structuredClone(row);
  }
  resolvePublishedProfileStorage(entry: Pick<BranchEntry, 'id' | 'projectId'>, profile: BuildProfile): BuildProfile {
      if (retiredExtraIds(this.getBranch(entry.id)).includes(profile.id)) throw new Error('storage_provision_unconfirmed');
      const target: ProfileStorageTarget = { kind: 'profile', projectId: entry.projectId || 'default', branchId: entry.id, serviceId: profile.id };
      const key = profileStorageTargetKey(target), row = this.getProfileStorageBinding(target);
      if (!row) {
          if (this.getProfileStorageBirths(target).length)
              throw new Error('storage_provision_unconfirmed');
          return profile;
      }
      const declaration = this.getProfileStorageDeclaration(target);
      if (!declaration || declaration.branchIdentity !== row.branchIdentity || declaration.declarationDigest !== row.declarationDigest || row.names.length === 0)
          throw new Error('storage_provision_unconfirmed');
      const original = profileStorageDeclarationDigest(profile), resolved = profileStorageDeclarationDigest({ ...profile, cacheMounts: row.mounts });
      if (original !== row.declarationDigest && original !== resolved)
          throw new Error('storage_provision_unconfirmed');
      for (const name of row.names) {
          const birth = this.state.storageBirths?.[name];
          if (!birth || birth.stage !== 'published' || !birth.createIssued || birth.serviceDigest !== storageProvisionDigest(row) || birth.operationId !== row.operationId || birth.binding.scope !== 'branch-private' || birth.binding.projectId !== target.projectId || birth.binding.branchId !== target.branchId || birth.binding.serviceId !== target.serviceId)
              throw new Error('storage_provision_unconfirmed');
      }
      return { ...structuredClone(profile), cacheMounts: structuredClone(row.mounts) };
  }
  async publishProfileStorageDurably(input: ProfileStorageBinding, assertCurrent: () => void): Promise<void> {
      const row = structuredClone(input), target = row.target, key = profileStorageTargetKey(target), names = row.names;
      const births = names.map(n => this.state.storageBirths?.[n]);
      const fence = () => { assertCurrent(); const d = this.getProfileStorageDeclaration(target); if (!d || d.branchIdentity !== row.branchIdentity || d.declarationDigest !== row.declarationDigest || this.state.profileStorageBindings?.[key] || !names.length || new Set(names).size !== names.length || births.some((b, i) => !b || this.state.storageBirths?.[names[i]] !== b || b.stage !== 'confirmed' || b.operationId !== row.operationId || b.serviceDigest !== storageProvisionDigest(row) || b.binding.scope !== 'branch-private' || b.binding.branchId !== target.branchId || b.binding.projectId !== target.projectId || b.binding.serviceId !== target.serviceId))
          throw new Error('storage_provision_unconfirmed'); this.assertFreshProfileStorageTarget(target); };
      fence();
      if (this.profileStorageDrafts.has(key) || this.state.profileStoragePublications?.[key])
          throw new Error('storage_provision_unconfirmed');
      this.profileStorageDrafts.set(key, row);
      try {
          this.save(HINT_GLOBAL);
          await this.flush(target.projectId);
          fence();
          this.committingProfileStorage.add(key);
          this.save(HINT_GLOBAL);
          await this.flush(target.projectId);
          fence();
          this.state.profileStorageBindings ??= {};
          this.state.profileStorageBindings[key] = row;
          for (const b of births)
              this.state.storageBirths![b!.name] = { ...b!, seq: b!.seq + 1, stage: 'published', updatedAt: new Date().toISOString() };
          this.profileStorageDrafts.delete(key);
          this.committingProfileStorage.delete(key);
      }
      catch (error) {
          this.profileStorageDrafts.delete(key);
          this.committingProfileStorage.delete(key);
          // Roll back the private/public projection; retain a hold if ACK of compensation is unknown.
          try {
              this.save(HINT_GLOBAL);
              await this.flush(null);
          }
          catch {
              this.state.profileStoragePublications ??= {};
              this.state.profileStoragePublications[key] = { binding: row };
          }
          throw error;
      }
  }

  getStorageBirth(name: string): StorageBirth | undefined {
    const row = this.state.storageBirths?.[name]; return row && structuredClone(row);
  }

  getStorageBirthsForService(projectId: string, serviceId: string): StorageBirth[] {
    return Object.values(this.state.storageBirths || {}).filter(row => row.binding.scope==='project-shared' && row.binding.projectId === projectId && row.binding.serviceId === serviceId).map(row => structuredClone(row));
  }

  /** Unknown/partial first allocation holds R; legacy owner-bound volumes without a P journal retain their existing R checks. */
  storageBirthRequirements(plan: DeploymentStoragePlan): StorageBirthRequirements {
    const requirements: StorageBirthRequirements = {};
    // A zero-volume candidate still has an owner: never shrink its retained denominator.
    const owner = plan.owner;
    if (owner) for (const row of Object.values(this.state.storageBirths || {})) {
      const b = row.binding;
      if (b.projectId !== owner.projectId || b.serviceId !== owner.serviceId
          || (owner.branchId ? b.scope !== 'branch-private' || b.branchId !== owner.branchId : b.scope !== 'project-shared')) continue;
      if (!plan.mounts.some(m => m.kind === 'volume' && m.source === row.name
          && storageProvisionDigest(m.storage) === storageProvisionDigest(b))) throw new Error('storage_provision_unconfirmed');
    }
    for (const mount of plan.mounts.filter(m => m.kind === 'volume')) {
      const row = this.state.storageBirths?.[mount.source]; if (!row) { if(mount.storage?.policy) throw new Error('storage_provision_unconfirmed'); continue; }
      if (row.stage !== 'published' || !row.createIssued || row.name !== stableStorageVolumeName(row.binding)
        || storageProvisionDigest(row.binding) !== storageProvisionDigest(mount.storage)
        || !row.observation || row.observation.labels['cds.storage.birth'] !== row.birthNonce
        || Object.values(this.state.storageProvisionPublications || {}).some(p => p.names.includes(row.name)) || Object.values(this.state.profileStoragePublications||{}).some(p=>p.binding.names.includes(row.name))) throw new Error('storage_provision_unconfirmed');
      if (row.binding.policy) validateBoundedStorageProof(row.observation.bounded);
      else if (row.observation.bounded) throw new Error('storage_provision_unconfirmed');
      requirements[row.name] = {birthNonce:row.birthNonce,daemonId:row.daemonId,mountpoint:row.observation.mountpoint,createdAt:row.observation.createdAt,...(row.observation.bounded ? {bounded:structuredClone(row.observation.bounded)} : {})};
    }
    return requirements;
  }

  async writeStorageBirthDurably(input: StorageBirth, expectedSeq: number | undefined, assertCurrent: () => void): Promise<void> {
    const row = structuredClone(input), previous = this.state.storageBirths?.[row.name]; assertCurrent();
    if (row.observation) {
      if(row.binding.policy) validateBoundedStorageProof(row.observation.bounded);
      else if(row.observation.bounded) throw new Error('storage_provision_unconfirmed');
    }
    const declaredTarget=(row as StorageBirth & {target?:unknown}).target;const expectedTarget=row.binding.scope==='branch-private'?{kind:'profile',projectId:row.binding.projectId,branchId:row.binding.branchId,serviceId:row.binding.serviceId}:{kind:'infra',projectId:row.binding.projectId,serviceId:row.binding.serviceId};
    if((row.binding.scope==='branch-private'||declaredTarget!==undefined)&&storageProvisionDigest(declaredTarget)!==storageProvisionDigest(expectedTarget))throw new Error('storage_provision_unconfirmed');
    if (row.version !== 1 || row.name !== stableStorageVolumeName(row.binding) || !['project-shared','branch-private'].includes(row.binding.scope)
      || !/^[a-f0-9]{48}$/.test(row.birthNonce) || !/^[a-f0-9]{64}$/.test(row.planDigest) || !/^[a-f0-9]{64}$/.test(row.serviceDigest)
      || previous?.seq !== expectedSeq || row.seq !== (expectedSeq || 0) + 1 || row.stage === 'published'
      || !this.getProject(row.binding.projectId) || !Number.isFinite(Date.parse(row.createdAt)) || !Number.isFinite(Date.parse(row.updatedAt))) throw new Error('storage_provision_unconfirmed');
    if (!previous) {
      if (row.stage !== 'intent' || row.createIssued || Object.keys(this.state.storageBirths || {}).length >= 1024
        || (row.binding.scope==='project-shared'?this.getInfraServiceForProjectAndId(row.binding.projectId,row.binding.serviceId):!this.getProfileStorageDeclaration({kind:'profile',projectId:row.binding.projectId,branchId:row.binding.branchId!,serviceId:row.binding.serviceId})||!!this.getBranch(row.binding.branchId!)?.services[row.binding.serviceId])) throw new Error('storage_provision_unconfirmed');
    } else {
      const unchanged = { ...row, seq: previous.seq, stage: previous.stage, createIssued: previous.createIssued, updatedAt: previous.updatedAt, observation: previous.observation };
      const allowed = row.stage === 'held' && previous.stage !== 'published'
        || previous.stage === 'intent' && row.stage === 'issued' && row.createIssued
        || previous.stage === 'issued' && row.stage === 'confirmed' && row.createIssued && !!row.observation;
      if (!allowed || previous.createIssued && !row.createIssued || storageProvisionDigest(unchanged) !== storageProvisionDigest(previous)) throw new Error('storage_provision_unconfirmed');
    }
    this.state.storageBirths ??= {}; this.state.storageBirths[row.name] = row;
    this.save(HINT_GLOBAL); await this.flush(row.binding.projectId); assertCurrent();
    if (this.state.storageBirths[row.name] !== row) throw new Error('storage_provision_unconfirmed');
  }

  /** Fresh infra stays private while the birth-confirmed configuration waits for both persistence barriers. */
  async publishProvisionedInfraDurably(service: InfraService,names: string[],operationId: string,assertCurrent: () => void): Promise<void> {
    const draft = { service: structuredClone(service), names: [...names], operationId }, key = JSON.stringify([service.projectId, service.id]);
    const births = names.map(name => this.state.storageBirths?.[name]), project = this.getProject(service.projectId);
    const fence = () => {
      assertCurrent();
      if (!project || this.getProject(service.projectId) !== project || service.scope !== 'project' || !names.length || new Set(names).size !== names.length || this.getInfraServiceForProjectAndId(service.projectId,service.id)
        || births.some((row,i) => !row || this.state.storageBirths?.[names[i]] !== row || row.stage !== 'confirmed'
          || row.operationId !== operationId || row.serviceDigest !== storageProvisionDigest(draft.service)
          || row.binding.projectId !== service.projectId || row.binding.serviceId !== service.id)) throw new Error('storage_provision_unconfirmed');
    };
    fence();
    if (this.storageProvisionDrafts.has(key) || this.state.storageProvisionPublications?.[key]) throw new Error('storage_provision_unconfirmed');
    this.storageProvisionDrafts.set(key,draft);
    try {
      this.save(HINT_GLOBAL); await this.flush(service.projectId); fence();
      this.committingStorageProvisions.add(key); this.save(HINT_GLOBAL); await this.flush(service.projectId); fence();
      this.state.infraServices.push(structuredClone(draft.service));
      for (const row of births) this.state.storageBirths![row!.name] = {...row!,seq:row!.seq+1,stage:'published',updatedAt:new Date().toISOString()};
      this.storageProvisionDrafts.delete(key); this.committingStorageProvisions.delete(key);
    } catch (error) {
      this.storageProvisionDrafts.delete(key); this.committingStorageProvisions.delete(key);
      try { this.save(HINT_GLOBAL); await this.flush(null); }
      catch { this.state.storageProvisionPublications ??= {}; this.state.storageProvisionPublications[key] = draft; }
      throw error;
    }
  }



  /** 验收切片在 flush 成功前不对读取发布，失败不留下虚假领取状态。changed 声明这次改了哪几轮；不给就整体重写。 */
  async persistAcceptanceState(
    templates: import('../acceptance-types.js').AcceptanceTemplate[],
    tasks: import('../acceptance-types.js').StoredAcceptanceTask[],
    changed?: { taskIds: string[]; templates: boolean },
  ): Promise<void> {
    const hints: StateSaveHint[] = changed
      ? [...changed.taskIds.map((id): StateSaveHint => ({ kind: 'acceptanceTasks', id })), ...(changed.templates ? [{ kind: 'global' } as const] : [])]
      : [{ kind: 'acceptanceTasks' }, { kind: 'global' }];
    const previousTemplates = this.state.acceptanceTemplates;
    const previousTasks = this.state.acceptanceTasks;
    // backingStore.save 可以排队，故必须等待 flush；不能用 save 的返回值冒充落库。
    this.state.acceptanceTemplates = templates;
    this.state.acceptanceTasks = tasks;
    try {
      this.save(hints);
      await this.flush();
    } catch (error) {
      this.state.acceptanceTemplates = previousTemplates;
      this.state.acceptanceTasks = previousTasks;
      // 尝试撤回可能已入队的快照；失败仍向调用者报告，不返回租约票据。
      try { this.save(hints); await this.flush(); } catch { /* 原错误为权威结果 */ }
      throw error;
    }
  }

  // ── Scheduled jobs ──

  listScheduledJobs(projectId?: string): ScheduledJob[] {
    const jobs = (this.state.scheduledJobs || []).map(normalizeScheduledJobShape);
    return projectId ? jobs.filter((job) => job.projectId === projectId) : [...jobs];
  }

  getScheduledJob(id: string): ScheduledJob | undefined {
    const job = (this.state.scheduledJobs || []).find((item) => item.id === id);
    return job ? normalizeScheduledJobShape(job) : undefined;
  }

  upsertScheduledJob(job: ScheduledJob): ScheduledJob {
    if (!this.state.scheduledJobs) this.state.scheduledJobs = [];
    const idx = this.state.scheduledJobs.findIndex((item) => item.id === job.id);
    if (idx >= 0) this.state.scheduledJobs[idx] = job;
    else this.state.scheduledJobs.push(job);
    this.save(HINT_RUNTIME);
    return job;
  }

  deleteScheduledJob(id: string): boolean {
    if (!this.state.scheduledJobs) this.state.scheduledJobs = [];
    const before = this.state.scheduledJobs.length;
    this.state.scheduledJobs = this.state.scheduledJobs.filter((job) => job.id !== id);
    if (before === this.state.scheduledJobs.length) return false;
    this.save(HINT_RUNTIME);
    return true;
  }

  listScheduledJobRuns(options: { projectId?: string; jobId?: string; limit?: number } = {}): ScheduledJobRun[] {
    const limit = Math.min(Math.max(options.limit || 100, 1), 500);
    let runs = [...(this.state.scheduledJobRuns || [])];
    if (options.projectId) runs = runs.filter((run) => run.projectId === options.projectId);
    if (options.jobId) runs = runs.filter((run) => run.jobId === options.jobId);
    return runs
      .sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt))
      .slice(0, limit);
  }

  upsertScheduledJobRun(input: ScheduledJobRun): ScheduledJobRun {
    // 日志先截断再入库：它是这条记录里唯一无界的字段。
    const run: ScheduledJobRun = input.log
      ? { ...input, log: truncateLogTail(input.log, SCHEDULED_JOB_RUN_LOG_MAX_BYTES) }
      : input;
    if (!this.state.scheduledJobRuns) this.state.scheduledJobRuns = [];
    const idx = this.state.scheduledJobRuns.findIndex((item) => item.id === run.id);
    if (idx >= 0) this.state.scheduledJobRuns[idx] = run;
    else this.state.scheduledJobRuns.push(run);
    // 保留策略按「每个任务各留 N 条」，不是全局一刀切。
    // 全局环形缓冲下，一个每 5 分钟的任务一天写 288 条，几天就能把日任务的
    // 历史整段挤掉——「最近 20 次成功率」会静默缩水成「最近 3 次」，
    // 24 小时轴的左半边也只剩最近一两个小时。
    //
    // 全局上限仍然要有（防无限增长），但它**不能按全局新旧一刀切**：那样一排序，
    // 低频任务的记录天然全部靠后，任务数一多就被整段砍掉，恰好把上面这段防的
    // 事情又做了一遍（Codex #1471 P2：约 42 个任务各 120 条就撑满 5000）。
    // 改成按任务均分——先算出「每个任务最多留 k 条」里最大的那个 k，使总量不超上限，
    // 记录数不足 k 的任务一条不丢。高频任务先让位，低频任务的历史被完整保住。
    const byJob = new Map<string, ScheduledJobRun[]>();
    for (const item of [...this.state.scheduledJobRuns]
      .sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt))) {
      const list = byJob.get(item.jobId);
      if (list) list.push(item);
      else byJob.set(item.jobId, [item]);
    }
    // 现存任务与已删除任务**永远**分开算配额，不是只在任务数超上限时才分
    // （Codex #1471 P2 第四轮）：4950 个「建完就删、各留一条」的任务加一个活任务，
    // 组数 4951 没到上限、走不进整组淘汰那一档，可它们照样占着容量——均分的 k 被压到
    // 50，活任务 120 条被砍成 50，而每一条已删除任务的留档一条不少。留档挤掉在跑的
    // 任务，方向正好反了。
    //
    // 所以顺序固定为：现存任务先按每任务上限拿配额（装不下才在它们之间均分），
    // 剩下的容量才轮到已删除任务的留档；连一条都排不下就整组丢弃——留档看不看得到
    // 都不影响值班。两个桶内部都保持「最后活跃时刻靠前」的顺序（byJob 的插入顺序
    // 已经是按 queuedAt 降序建的）。
    const liveIds = new Set((this.state.scheduledJobs || []).map((job) => job.id));
    const live: ScheduledJobRun[][] = [];
    const orphan: ScheduledJobRun[][] = [];
    for (const list of byJob.values()) (liveIds.has(list[0].jobId) ? live : orphan).push(list);

    /**
     * 「每个任务最多留 k 条」里最大的可行 k，使总量不超 cap；记录数不足 k 的任务
     * 一条不丢。返回 0 表示连「每组一条」都放不下，调用方要整组淘汰。
     */
    const quotaWithin = (lists: ScheduledJobRun[][], cap: number): number => {
      if (lists.length === 0) return SCHEDULED_JOB_RUNS_PER_JOB;
      if (lists.length > cap) return 0;
      const counts = lists.map((list) => Math.min(list.length, SCHEDULED_JOB_RUNS_PER_JOB));
      const total = (k: number): number => counts.reduce((sum, n) => sum + Math.min(n, k), 0);
      if (total(SCHEDULED_JOB_RUNS_PER_JOB) <= cap) return SCHEDULED_JOB_RUNS_PER_JOB;
      let lo = 1;
      let hi = SCHEDULED_JOB_RUNS_PER_JOB;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (total(mid) <= cap) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    const keptLive: ScheduledJobRun[][] = [];
    const keptOrphan: ScheduledJobRun[][] = [];
    const liveQuota = quotaWithin(live, SCHEDULED_JOB_RUNS_GLOBAL_CAP);
    if (liveQuota === 0) {
      // 现存任务数本身超过上限：每组一条都放不下，只能按「最后活跃时刻」整组淘汰。
      for (const list of live.slice(0, SCHEDULED_JOB_RUNS_GLOBAL_CAP)) keptLive.push(list.slice(0, 1));
    } else {
      for (const list of live) keptLive.push(list.slice(0, liveQuota));
    }
    const remaining = SCHEDULED_JOB_RUNS_GLOBAL_CAP - keptLive.reduce((sum, list) => sum + list.length, 0);
    if (remaining > 0 && orphan.length > 0) {
      const orphanQuota = quotaWithin(orphan, remaining);
      if (orphanQuota === 0) {
        for (const list of orphan.slice(0, remaining)) keptOrphan.push(list.slice(0, 1));
      } else {
        for (const list of orphan) keptOrphan.push(list.slice(0, orphanQuota));
      }
    }

    // 第二道闸：条数达标了体积也得达标。分配方式必须**和第一道闸同一个口径**——
    // 按全局新旧砍会把每任务保留整个抵消掉：几个日志接近上限的高频任务就能吃光预算，
    // 一个低频活任务的历史被整段清零，健康度和细带全空（Codex #1471 P2 第二十轮）。
    // 改成「每个任务轮流拿一条」：先现存任务转圈，再已删除任务转圈，预算耗尽即止。
    // 低频任务的那几条在第一圈就拿到手，高频任务的第 120 条才最先被牺牲。
    const bounded: ScheduledJobRun[] = [];
    let bytes = 2; // []
    const fill = (columns: ScheduledJobRun[][]): boolean => {
      const depthMax = columns.reduce((max, col) => Math.max(max, col.length), 0);
      for (let depth = 0; depth < depthMax; depth += 1) {
        for (const col of columns) {
          if (depth >= col.length) continue;
          const item = col[depth];
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
          if (bytes + size > SCHEDULED_JOB_RUNS_MAX_BYTES) return false;
          bounded.push(item);
          bytes += size;
        }
      }
      return true;
    };
    if (fill(keptLive)) fill(keptOrphan);
    this.state.scheduledJobRuns = bounded
      .sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt));
    this.save(HINT_RUNTIME);
    return run;
  }

  // ── Branch management ──

  getBranch(id: string): BranchEntry | undefined {
    return Object.hasOwn(this.state.branches, id) ? this.state.branches[id] : undefined;
  }

  getAllBranches(): BranchEntry[] {
    return Object.values(this.state.branches);
  }

  /**
   * Lookup by the (projectId, git branch name) tuple. Useful when the id
   * formula depends on `project.legacyFlag` and that flag may have been
   * toggled after the branch was first created — in which case the stored
   * id won't match a freshly-computed one for the same logical branch.
   * Callers should prefer this over `getBranch(id)` when guarding against
   * duplicate creation or resolving a push/delete webhook to its existing
   * entry.
   */
  findBranchByProjectAndName(
    projectId: string,
    branchName: string,
  ): BranchEntry | undefined {
    return Object.values(this.state.branches || {}).find(
      (b) => (b.projectId || 'default') === projectId && b.branch === branchName,
    );
  }

  /** A new default/named entry cannot take any existing published short address. */
  assertBranchPreviewAddressAvailable(entry: BranchEntry): void {
    const branches = this.getAllBranches();
    const project = this.getProject(entry.projectId);
    let proposedProject = project;
    if (project && !project.mirror && !branches.some(b => b.projectId === entry.projectId && b.branch === entry.branch)) {
      proposedProject = { ...project, previewAddresses: { ...project.previewAddresses } };
      delete proposedProject.previewAddresses![entry.branch];
    }
    const profiles = this.getEffectiveProfilesForBranch(entry).map(p => resolveEffectiveProfile(p, entry));
    // Empty roots compare DNS labels only; the shared publisher still supplies
    // canonical, named-service and member encodings without inventing public URLs.
    const proposed = new Set(projectBranchPublishedHosts(entry, proposedProject, profiles, ['']));
    for (const owner of branches) {
      const ownerProject = this.getProject(owner.projectId);
      const claimed = [
        ...projectBranchPublishedHosts(owner, ownerProject,
          this.getEffectiveProfilesForBranch(owner).map(p => resolveEffectiveProfile(p, owner)), ['']),
        ...(owner.subdomainAliases || []).map(alias => `${alias.trim().toLowerCase()}.`),
      ];
      const conflict = claimed.find(host => proposed.has(host));
      if (conflict) throw new Error(`分支地址 "${conflict.slice(0, -1)}" 已被占用，请在占用项目修改地址后重试。`);
    }
  }

  addBranch(entry: BranchEntry): void {
    if (this.state.branches[entry.id]) {
      throw new Error(`分支 "${entry.id}" 已存在`);
    }
    worktreePathActivity.assertClaimable([entry.worktreePath,
      ...Object.values(entry.services || {}).map(s => s.sourceCheckoutPath).filter((p): p is string => !!p)]);
    // PR_B.1: 类型 `projectId: string` 已要求 caller 传入。这里仍然兜底到
    // legacy project 的真实 id（不是硬编码 'default'）—— 避免历史 callers
    // 没传 / 传空时产生孤儿引用，跟 migrateProjectScoping 一致语义。
    if (!entry.projectId) entry.projectId = this.resolveOrphanFallbackProject()?.id ?? 'default';
    const project = this.getProject(entry.projectId);
    if (githubExpressLocked(project)) this.assertExpressBranch(entry);
    if (project && !project.mirror && !Object.values(this.state.branches).some(branch => branch.projectId === entry.projectId && branch.branch === entry.branch)) {
      this.releasePreviewAddress(project, entry.branch, entry.id, '重新创建分支前释放遗留地址配置');
    }
    this.assertBranchPreviewAddressAvailable(entry);
    this.state.branches[entry.id] = entry;
  }

  updateBranchMeta(id: string, updates: { isFavorite?: boolean; notes?: string; tags?: string[]; isColorMarked?: boolean }): void {
    const branch = this.state.branches[id];
    if (!branch) throw new Error(`分支 "${id}" 不存在`);
    if (updates.isFavorite !== undefined) branch.isFavorite = updates.isFavorite;
    if (updates.notes !== undefined) branch.notes = updates.notes;
    if (updates.tags !== undefined) branch.tags = updates.tags;
    if (updates.isColorMarked !== undefined) branch.isColorMarked = updates.isColorMarked;
  }

  // ── Per-branch BuildProfile overrides ──
  //
  // These let a branch extend (rather than replace) the shared public
  // BuildProfile. Empty override = pure inheritance (legacy behavior).
  // Applied by `resolveEffectiveProfile()` at container start time.

  getBranchProfileOverrides(branchId: string): Record<string, BuildProfileOverride> {
    return this.state.branches[branchId]?.profileOverrides || {};
  }

  getBranchProfileOverride(branchId: string, profileId: string): BuildProfileOverride | undefined {
    return this.state.branches[branchId]?.profileOverrides?.[profileId];
  }

  private normalizeLockedDefaults(project: Project): void {
    if (!githubExpressLocked(project)) return;
    const profiles = (this.state.buildProfiles || []).filter(p => p.projectId === project.id);
    project.defaultDeployModes = Object.fromEntries(profiles.map(p => [p.id, 'express']));
  }

  private assertExpressBranch(branch: Pick<BranchEntry, 'extraProfiles' | 'profileOverrides'>): void {
    for (const extra of branch.extraProfiles || []) assertExpressDefinition(extra);
    if (!Object.values(branch.profileOverrides || {}).every(validExpressOverride)) throw new GithubExpressError();
  }

  private guardExpressProfile(next: BuildProfile, previous?: BuildProfile): BuildProfile {
    if (previous && githubExpressLocked(this.getProject(previous.projectId))
      && (next.projectId !== previous.projectId || next.id !== previous.id)) throw new GithubExpressError();
    if (!githubExpressLocked(this.getProject(next.projectId))) return next;
    const normalized = expressBaseline(next);
    assertExpressDefinition(normalized);
    return normalized;
  }

  /** Simulate every import prefix before publishing the first profile or allocating storage. */
  assertBuildProfileBatchStorageAllowed(incoming: readonly BuildProfile[]): void {
    let rows = [...this.state.buildProfiles];
    for (const input of incoming) {
      normalizeDeployModeImages(input.deployModes);
      const index = rows.findIndex(p=>p.id===input.id);
      const candidate = index >= 0 ? {...rows[index],...input} : {...input,
        projectId:input.projectId || this.resolveOrphanFallbackProject()?.id || 'default'};
      const normalized = this.guardExpressProfile(candidate, rows[index]);
      rows = index >= 0 ? rows.map((p,i)=>i===index?normalized:p) : [...rows,normalized];
      this.assertProfileStorageDeclarationsPreserved(undefined,rows);
    }
  }

  /** Pure whole-candidate check, before any metadata, P, runtime or snapshot mutation. */
  assertProfileStorageDeclarationsPreserved(
    branches: readonly BranchEntry[] = Object.values(this.state.branches || {}),
    profiles: readonly BuildProfile[] = this.state.buildProfiles,
    effectiveEnv?: ReadonlyMap<string, readonly string[]>,
  ): void {
    for (const branch of branches) {
      const projectId = branch.projectId || 'default';
      const slug = this.getProject(projectId)?.slug;
      assertBranchServiceIsolation(profiles.filter(p => (p.projectId || 'default') === projectId), branch,
        (this.state.infraServices || []).filter(s => !s.projectId || s.projectId === projectId).map(s => s.id),
        slug ? `-${slug}` : '', p => {
          if (!effectiveEnv) return Object.values(resolveEffectiveProfile(p, branch).env || {});
          const values = effectiveEnv.get(p.id);
          if (!values) throw new Error('无法核对服务的运行环境');
          return values;
        });
    }
    const targets = new Map<string, ProfileStorageTarget>();
    const add = (t: ProfileStorageTarget) => targets.set(profileStorageTargetKey(t), t);
    for (const row of Object.values(this.state.storageBirths || {})) if (row.binding.scope === 'branch-private')
      add({kind:'profile',projectId:row.binding.projectId,branchId:row.binding.branchId!,serviceId:row.binding.serviceId});
    for (const row of [...this.profileStorageDrafts.values(), ...Object.values(this.state.profileStorageBindings || {}),
      ...Object.values(this.state.profileStoragePublications || {}).map(p => p.binding)]) add(row.target);
    for (const branch of Object.values(this.state.branches || {})) for (const profile of this.getEffectiveProfilesForBranch(branch))
      for (const mount of profile.cacheMounts || []) if (mount.storage?.scope === 'branch-private' && mount.storage.branchId === branch.id)
        add({kind:'profile',projectId:branch.projectId || 'default',branchId:branch.id,serviceId:profile.id});
    const imports = activeImports(this.state.storageInstanceId);
    for (const {owner} of imports) {
      for (const branch of branches) {
        if (branch.projectId !== owner.projectId || (owner.branchId && owner.branchId !== branch.id)) continue;
        const before = this.getBranch(branch.id);
        if (!before) continue;
        const original = this.getEffectiveProfilesForBranch(before).find(p => p.id === owner.serviceId);
        if (!original) continue;
        const effective = resolveEffectiveProfile(original,before);
        if (migratedProfile(effective,before,this.state.storageInstanceId) !== effective)
          add({kind:'profile',projectId:owner.projectId,branchId:branch.id,serviceId:owner.serviceId});
      }
    }
    const candidates = new Map(branches.map(b => [b.id,b]));
    for (const t of targets.values()) {
      const candidate = candidates.get(t.branchId); if (!candidate) continue;
      const original = this.getBranch(t.branchId);
      const members = (branch: BranchEntry | undefined, rows: readonly BuildProfile[]) => ({
        projectId:branch?.projectId || 'default',
        excluded:branch?.excludedProjectProfileIds?.includes(t.serviceId) || false,
        project:rows.filter(p=>(p.projectId || 'default')===t.projectId && p.id===t.serviceId),
        extra:(branch?.extraProfiles || []).filter(p=>p.id===t.serviceId),
        override:branch?.profileOverrides?.[t.serviceId] || {},
      });
      // An unchanged historical orphan cannot freeze other projects. An affected
      // orphan still fails closed; a new same-id profile cannot silently adopt it.
      if (storageProvisionDigest(members(original,this.state.buildProfiles)) === storageProvisionDigest(members(candidate,profiles))) continue;
      const pick = (branch: BranchEntry | undefined, rows: readonly BuildProfile[]) => {
        if (!branch || (branch.projectId || 'default') !== t.projectId) return null;
        const baseline = rows.filter(p => (p.projectId || 'default') === t.projectId);
        const raw = mergeBranchProfiles(baseline, branch).find(p => p.id === t.serviceId);
        if (!raw || raw.projectId !== t.projectId) return null;
        return {source:baseline.some(p=>p.id===t.serviceId)?'project':'branch',declaration:profileStorageDeclarationDigest(resolveEffectiveProfile(raw,branch))};
      };
      const before = pick(original,this.state.buildProfiles), after = pick(candidate,profiles);
      if (!before || !after || storageProvisionDigest(before) !== storageProvisionDigest(after))
        throw new Error('storage_retained_profile_mutation_refused: 服务持有已分配或待确认的私有存储，请保留服务与存储声明');
      // Keep persisted v1 publication digests compatible. Revalidate the exact
      // candidate plan with retained mounts before accepting workspace/mode edits.
      const effective = resolveEffectiveProfile(mergeBranchProfiles(profiles.filter(p=>(p.projectId || 'default')===t.projectId),candidate).find(p=>p.id===t.serviceId)!,candidate);
      const k=profileStorageTargetKey(t), row=this.profileStorageDrafts.get(k)
        || this.state.profileStorageBindings?.[k] || this.state.profileStoragePublications?.[k]?.binding;
      if (!row && this.getProfileStorageBirths(t).length) {
        const previousRaw=mergeBranchProfiles(this.getBuildProfilesForProject(t.projectId),original!).find(p=>p.id===t.serviceId)!;
        const previous=resolveEffectiveProfile(previousRaw,original!);
        const shape=(p:BuildProfile)=>[p.workDir || '.',p.containerWorkDir || '/app',!!p.prebuiltImage,!!p.managedBuild];
        if(storageProvisionDigest(shape(previous))!==storageProvisionDigest(shape(effective)))throw new Error('storage_retained_profile_mutation_refused: 存储分配尚未确认');
      }
      const mounts=row?.mounts || effective.cacheMounts || [];
      const instanceId=mounts.find(m=>m.storage)?.storage?.instanceId || this.state.storageInstanceId;
      try { withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(candidate,migratedProfile({...effective,cacheMounts:mounts},candidate,instanceId),{storageInstanceId:instanceId}))); }
      catch { throw new Error('storage_retained_profile_mutation_refused: 挂载目标与候选工作区不兼容'); }
    }
  }

  /**
   * Replace the override for one profile on one branch. Passing an empty
   * object clears all fields but keeps the entry (equivalent to inheriting
   * everything from the baseline). Use `clearBranchProfileOverride` to
   * remove the entry entirely.
   */
  setBranchProfileOverride(branchId: string, profileId: string, override: BuildProfileOverride): void {
    const branch = this.state.branches[branchId];
    if (!branch) throw new Error(`分支 "${branchId}" 不存在`);
    if (retiredExtraIds(branch).includes(profileId)) throw new Error('已退役的服务不可修改');
    if (githubExpressLocked(this.getProject(branch.projectId)) && !validExpressOverride(override)) throw new GithubExpressError();
    const candidate={...branch,profileOverrides:{...branch.profileOverrides,[profileId]:sanitizeProfileOverride(override) ?? {}}};
    this.assertProfileStorageDeclarationsPreserved(Object.values(this.state.branches).map(b=>b===branch?candidate:b));
    if (!branch.profileOverrides) branch.profileOverrides = {};
    // writer 端就剥掉 null 结构哨兵字段，让新 override 一开始就干净（不写 containerPort:null /
    // dockerImage:null 这类「该继承」的伪值）。与 applyProfileOverride 的 merge 端 sanitize 双保险，
    // 整类 null-覆盖部署故障一次性根治（见 container.ts sanitizeProfileOverride 注释）。
    branch.profileOverrides[profileId] = {
      ...(sanitizeProfileOverride(override) ?? {}),
      updatedAt: new Date().toISOString(),
    };
  }

  /** Remove the override entry for one profile, restoring full inheritance. */
  clearBranchProfileOverride(branchId: string, profileId: string): void {
    const branch = this.state.branches[branchId];
    if (!branch?.profileOverrides) return;
    if (retiredExtraIds(branch).includes(profileId)) throw new Error('已退役的服务不可修改');
    const candidate={...branch,profileOverrides:{...branch.profileOverrides}};
    delete candidate.profileOverrides[profileId];
    this.assertProfileStorageDeclarationsPreserved(Object.values(this.state.branches).map(b=>b===branch?candidate:b));
    delete branch.profileOverrides[profileId];
    if (Object.keys(branch.profileOverrides).length === 0) {
      delete branch.profileOverrides;
    }
  }

  // ── Per-branch subdomain aliases ──
  //
  // Aliases are DNS labels that route to a branch via `<alias>.<rootDomain>`
  // in addition to the default `<slug>.<rootDomain>`. Used by ProxyService's
  // `extractPreviewBranch()` before falling back to the slug lookup.

  getBranchSubdomainAliases(branchId: string): string[] {
    return this.state.branches[branchId]?.subdomainAliases || [];
  }

  getBranchCustomDomains(branchId: string): string[] {
    return this.state.branches[branchId]?.customDomains || [];
  }

  /**
   * Replace the alias list for a branch. Validates that the branch exists
   * but does NOT validate DNS format or cross-branch collisions — those
   * checks live in the API layer so the caller can return 400 with a
   * specific reason. Pass an empty array to clear.
   */
  setBranchSubdomainAliases(branchId: string, aliases: string[]): void {
    const branch = this.state.branches[branchId];
    if (!branch) throw new Error(`分支 "${branchId}" 不存在`);
    if (!aliases || aliases.length === 0) {
      delete branch.subdomainAliases;
      return;
    }
    branch.subdomainAliases = [...aliases];
  }

  setBranchCustomDomains(branchId: string, domains: string[]): void {
    const branch = this.state.branches[branchId];
    if (!branch) throw new Error(`分支 "${branchId}" 不存在`);
    if (!domains || domains.length === 0) {
      delete branch.customDomains;
      return;
    }
    branch.customDomains = [...domains];
  }

  /**
   * Find which branch owns a given subdomain label. Checks both:
   *   1) any branch.subdomainAliases (exact, case-insensitive match)
   *   2) branch slug itself (fallback — default route)
   *
   * Used by ProxyService to route `<label>.<rootDomain>` traffic.
   * Returns the branch id (slug key) or null.
   */
  findBranchByAlias(label: string): string | null {
    if (!label) return null;
    const normalized = label.toLowerCase();
    for (const branch of Object.values(this.state.branches)) {
      if (branch.subdomainAliases?.some(a => a.toLowerCase() === normalized)) {
        return branch.id;
      }
    }
    return null;
  }

  /**
   * Find alias collisions across branches. Given a candidate list of aliases
   * for `branchId`, return any that are already owned by a different branch
   * (either as that branch's slug or as another branch's alias). Case-insensitive.
   * Used by the PUT handler to return 409 with a clear reason.
   */
  findAliasCollisions(branchId: string, candidateAliases: string[]): Array<{ alias: string; conflictWith: string; reason: 'slug' | 'alias' }> {
    const conflicts: Array<{ alias: string; conflictWith: string; reason: 'slug' | 'alias' }> = [];
    for (const candidate of candidateAliases) {
      const normalized = candidate.toLowerCase();
      for (const other of Object.values(this.state.branches)) {
        if (other.id === branchId) continue;
        // Collision: candidate equals another branch's slug
        if (other.id.toLowerCase() === normalized || projectBranchPreviewSlugs(other, this.getProject(other.projectId)).includes(normalized)) {
          conflicts.push({ alias: candidate, conflictWith: other.id, reason: 'slug' });
          continue;
        }
        // Collision: candidate equals another branch's alias
        if (other.subdomainAliases?.some(a => a.toLowerCase() === normalized)) {
          conflicts.push({ alias: candidate, conflictWith: other.id, reason: 'alias' });
        }
      }
    }
    return conflicts;
  }

  findCustomDomainCollisions(branchId: string, candidateDomains: string[]): Array<{ domain: string; conflictWith: string }> {
    const conflicts: Array<{ domain: string; conflictWith: string }> = [];
    for (const candidate of candidateDomains) {
      const normalized = candidate.toLowerCase();
      for (const other of Object.values(this.state.branches)) {
        if (other.id === branchId) continue;
        if (other.customDomains?.some((d) => d.toLowerCase() === normalized)) {
          conflicts.push({ domain: candidate, conflictWith: other.id });
        }
      }
    }
    return conflicts;
  }

  private releasePreviewAddress(project: Project, ref: string, branchId: string, result: string): void {
    if (!project.previewAddresses || !Object.hasOwn(project.previewAddresses, ref)) return;
    const before = project.previewAddresses[ref];
    const addresses = { ...project.previewAddresses };
    delete addresses[ref];
    // Replace the project rather than mutating a pending save's snapshot. A failed
    // concurrent save must not roll this release back and resurrect the old claim.
    this.updateProject(project.id, {
      previewAddresses: addresses,
      previewAddressAudit: [...(project.previewAddressAudit || []), {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        actor: 'system:branch-lifecycle',
        branchId,
        action: 'release',
        scope: 'branch',
        result,
        before: { gitBranch: ref, branchAddress: before },
        after: { branchAddress: null },
      }],
    }, { actor: 'system:branch-lifecycle' });
  }

  /** Historical audit may outlive a branch; active address claims must not. */
  private pruneOrphanedPreviewAddresses(): void {
    for (const project of this.state.projects || []) {
      const activeRefs = new Set(Object.values(this.state.branches)
        .filter(branch => branch.projectId === project.id).map(branch => branch.branch));
      for (const ref of Object.keys(project.previewAddresses || {})) {
        if (!activeRefs.has(ref)) {
          this.releasePreviewAddress(this.getProject(project.id)!, ref, '', '已删除分支的遗留地址配置已释放');
        }
      }
    }
  }

  /**
   * 删分支，并级联清掉**绑在这条分支上**的自定义监控。
   *
   * 返回被清掉的监控 id，调用方据此把运行态台账也抹掉（forgetTargets）。
   * 返回值是新增的，原来返回 void——忽略它的调用方行为不变。
   *
   * 为什么必须级联（2026-09-09）：项目级 Key 自助登记的监控指向的是某条分支的
   * 预览地址，而分支是会消失的。分支删了监控还在，就变成一条**永远红着的死地址**：
   * 它不是故障，却长期占着故障位，把真告警淹掉，最后所有人学会无视这块面板。
   * 项目删除早就有同款级联（同一个理由），分支这一层此前是漏的。
   *
   * 只清 boundBranchId 命中的：管理员手动加的监控没有这个绑定，不受影响——
   * 那是人明确要盯的东西，不该因为某条分支没了就替他删掉。
   */
  /** Keep the declaration and journal needed to resolve retained private storage.
   * This is not deallocation. Call before runtime/log/worktree cleanup as well as
   * through removeBranch's final State fence. All birth stages are retained.
   */
  assertBranchStorageRemovalAllowed(id: string): void {
    const branch = this.state.branches[id];
    if (!branch) return;
    const projectId = branch.projectId || 'default';
    const ownsTarget = (target: {projectId: string; branchId: string}) =>
      target.projectId === projectId && target.branchId === id;
    const ownsBinding = (binding?: StorageBinding) => binding?.scope === 'branch-private'
      && binding.projectId === projectId && binding.branchId === id;
    const declarations = [
      ...this.getBuildProfilesForProject(projectId),
      ...Object.values(branch.profileOverrides || {}),
      ...(branch.extraProfiles || []),
    ];
    const retained = activeImports(this.state.storageInstanceId).some(({owner}) => owner.projectId === projectId && owner.branchId === id)
      || Object.values(this.state.storageBirths || {}).some(row => ownsBinding(row.binding))
      || [...this.profileStorageDrafts.values()].some(row => ownsTarget(row.target))
      || Object.values(this.state.profileStoragePublications || {}).some(row => ownsTarget(row.binding.target))
      || Object.values(this.state.profileStorageBindings || {}).some(row => ownsTarget(row.target))
      || declarations.some(profile => 'cacheMounts' in profile && profile.cacheMounts?.some(mount => ownsBinding(mount.storage)));
    if (retained) throw new Error('storage_retained_branch_delete_refused: 分支含已分配、已声明或待确认的私有存储，请保留完整分支配置并改用停止');
  }

  removeBranch(id: string): string[] {
    this.assertBranchStorageRemovalAllowed(id);
    if (!this.state.branches[id]) {
      throw new Error(`分支 "${id}" 不存在`);
    }
    const branch = this.state.branches[id];
    const project = this.getProject(branch.projectId);
    if (project) this.releasePreviewAddress(project, branch.branch, id, '分支已删除，地址配置已释放');
    delete this.state.branches[id];
    if (this.state.defaultBranch === id) {
      this.state.defaultBranch = null;
    }
    const orphaned = Object.values(this.state.uptimeMonitors || {})
      .filter((monitor) => monitor.boundBranchId === id)
      .map((monitor) => monitor.id);
    for (const mid of orphaned) this.deleteUptimeMonitorState(mid);
    if (orphaned.length > 0) {
      for (const listener of this.orphanedMonitorListeners) {
        // 各自 try/catch：一个观察者抛了不该让删分支这件事失败。
        try {
          listener(orphaned);
        } catch {
          // 观察者自己的问题，不影响删除结果
        }
      }
    }
    // Mongo uses the live branch id set to detect deletion. Keep the caller's staged logs,
    // default branch and orphaned monitor state. Address release saves its project separately.
    this.save([{ kind: 'branches', id }, { kind: 'global' }, { kind: 'activityLogs' }]);
    return orphaned;
  }

  setDefaultBranch(id: string | null): void {
    this.state.defaultBranch = id;
  }

  /**
   * 设置某个项目的 default branch（写入 project.defaultBranch）。
   *
   * 2026-04-27 (Bugbot Medium review): 不再无条件刷新 state.defaultBranch。
   * 之前的"setProjectDefaultBranch 顺手刷 state 全局值"是 last-writer-wins,
   * 多项目环境下 setProjectDefaultBranch('B', xxx) 会把项目 A 设过的全局值
   * 覆盖掉, proxy.ts 没 projectId 上下文时回落到错的默认分支。
   *
   * 现行约定：state.defaultBranch 只是 PR_A 迁移期的 read-only fallback,
   * 由 migrateGlobalsToProjects() 一次性 seed, 之后 setProject* 不再写它。
   * 老 setDefaultBranch(id) 显式 API 仍然能改它（保留 legacy 调用兼容）。
   */
  setProjectDefaultBranch(projectId: string, branchId: string | null, { seedGlobal = true } = {}): void {
    const project = this.getProject(projectId);
    if (project) {
      project.defaultBranch = branchId;
      project.updatedAt = new Date().toISOString();
    }
    // 仅在 legacy state.defaultBranch 还未被 seed 过 (== null/undefined) 时
    // 把第一个真实值塞进去，给 proxy.ts 这种 single-project 时代的兜底
    // 路径一个起步值。已经有值就不动。
    if (seedGlobal && this.state.defaultBranch == null && branchId) {
      this.state.defaultBranch = branchId;
    }
  }

  // ── Port allocation ──

  allocatePort(portStart: number, extraUsedPorts?: ReadonlySet<number>): number {
    const usedPorts = new Set<number>();
    for (const b of Object.values(this.state.branches)) {
      for (const svc of Object.values(b.services)) {
        for (const runtime of serviceRuntimeRefs(svc)) if (runtime.hostPort) usedPorts.add(runtime.hostPort);
      }
      // 复制集成员/专用隔离实例的端口同样保留（Codex 第二十五轮 P2）：stopped/
      // provisioning 成员不在 ss 可见集合里，分配序列绕回后会把它们保留的
      // hostPort 判给新部署——分支重启时既有成员容器因端口被占启动失败
      for (const rs of Object.values(b.replicaSets ?? {})) {
        for (const m of rs.members) {
          if (m.hostPort) usedPorts.add(m.hostPort);
        }
      }
      for (const snap of b.replicaDbSnapshots ?? []) {
        if (snap.dedicatedHostPort) usedPorts.add(snap.dedicatedHostPort);
      }
    }
    for (const svc of this.state.infraServices || []) {
      if (svc.hostPort) usedPorts.add(svc.hostPort);
    }
    for (const port of extraUsedPorts || []) {
      if (Number.isInteger(port) && port > 0) usedPorts.add(port);
    }

    const span = Math.max(1, Math.min(PORT_ALLOC_SCAN_SPAN, 65535 - portStart));
    const sequence = Math.max(0, this.state.nextPortIndex || 0);
    for (let i = 0; i < span; i++) {
      const offset = ((sequence + i) * PORT_ALLOC_STRIDE) % span;
      const port = portStart + offset;
      if (usedPorts.has(port)) continue;
      this.state.nextPortIndex = sequence + i + 1;
      return port;
    }
    throw new Error(`没有可用端口：扫描范围 ${portStart}-${portStart + span - 1} 已全部占用`);
  }

  // ── Routing rules ──

  getRoutingRules(): RoutingRule[] {
    return this.state.routingRules;
  }

  /** Look up a single routing rule by id. Used by mutate-routes for project-scope auth. */
  getRoutingRule(id: string): RoutingRule | undefined {
    return this.state.routingRules.find(r => r.id === id);
  }

  addRoutingRule(rule: RoutingRule): void {
    // PR_B.1: 兜底到 legacy project 的真实 id（不是硬编码 'default'）。
    if (!rule.projectId) rule.projectId = this.resolveOrphanFallbackProject()?.id ?? 'default';
    this.state.routingRules.push(rule);
    this.state.routingRules.sort((a, b) => a.priority - b.priority);
  }

  updateRoutingRule(id: string, updates: Partial<RoutingRule>): void {
    const idx = this.state.routingRules.findIndex(r => r.id === id);
    if (idx === -1) throw new Error(`路由规则 "${id}" 不存在`);
    Object.assign(this.state.routingRules[idx], updates);
    this.state.routingRules.sort((a, b) => a.priority - b.priority);
  }

  removeRoutingRule(id: string): void {
    this.state.routingRules = this.state.routingRules.filter(r => r.id !== id);
  }

  // ── Build profiles ──

  getBuildProfiles(): BuildProfile[] {
    return this.state.buildProfiles;
  }

  getBuildProfile(id: string): BuildProfile | undefined {
    return this.state.buildProfiles.find(p => p.id === id);
  }

  addBuildProfile(profile: BuildProfile): void {
    if (this.state.buildProfiles.some(p => p.id === profile.id)) {
      throw new Error(`构建配置 "${profile.id}" 已存在`);
    }
    // PR_B.1: 兜底到 legacy project 的真实 id（不是硬编码 'default'）。
    if (!profile.projectId) profile.projectId = this.resolveOrphanFallbackProject()?.id ?? 'default';
    if (profile.deployModes) profile.deployModes = normalizeDeployModeImages(profile.deployModes);
    profile = this.guardExpressProfile(profile);
    this.assertBuildProfileRuntimeBoundary(profile);
    this.assertProfileStorageDeclarationsPreserved(undefined,[...this.state.buildProfiles,profile]);
    this.state.buildProfiles.push(profile);
    const owner = this.getProject(profile.projectId);
    if (owner) this.normalizeLockedDefaults(owner);
  }

  updateBuildProfile(id: string, updates: Partial<BuildProfile>): void {
    const idx = this.state.buildProfiles.findIndex(p => p.id === id);
    if (idx === -1) throw new Error(`构建配置 "${id}" 不存在`);
    if (updates.deployModes) updates = { ...updates, deployModes: normalizeDeployModeImages(updates.deployModes) };
    const normalized = this.guardExpressProfile({ ...this.state.buildProfiles[idx], ...updates }, this.state.buildProfiles[idx]);
    if (githubExpressLocked(this.getProject(normalized.projectId))) updates = { ...updates, activeDeployMode: normalized.activeDeployMode };
    this.assertBuildProfileRuntimeBoundary({ ...this.state.buildProfiles[idx], ...updates });
    this.assertProfileStorageDeclarationsPreserved(undefined,this.state.buildProfiles.map((p,i)=>i===idx?{...p,...updates}:p));
    Object.assign(this.state.buildProfiles[idx], updates);
  }

  removeBuildProfile(id: string): void {
    this.assertProfileStorageDeclarationsPreserved(undefined,this.state.buildProfiles.filter(p => p.id !== id));
    const removed = this.state.buildProfiles.find(p => p.id === id);
    this.state.buildProfiles = this.state.buildProfiles.filter(p => p.id !== id);
    const owner = removed && this.getProject(removed.projectId);
    if (owner) this.normalizeLockedDefaults(owner);
  }

  private assertBuildProfileRuntimeBoundary(profile: BuildProfile): void {
    if (!isAgentRuntimeBuildProfile(profile)) return;
    const project = this.getProject(profile.projectId);
    if (project?.kind === 'shared-service') return;

    throw new Error(
      `构建配置 "${profile.id}" 看起来是 Claude Agent SDK runtime sidecar；` +
      'agent runtime 必须由 CDS shared-service runtime pool 管理，不能写入业务项目 BuildProfile。',
    );
  }

  // ── Operation logs ──

  // ── Deployment runs（分支部署唯一事实源）──

  addDeploymentRun(run: DeploymentRun, intent?: PersistedDeploymentIntent): DeploymentRun {
    if (!this.state.deploymentRuns) this.state.deploymentRuns = {};
    if (this.state.deploymentRuns[run.id]) {
      throw new Error(`DeploymentRun already exists: ${run.id}`);
    }
    const branch = this.state.branches[run.branchId];
    if (!branch) throw new Error(`分支 "${run.branchId}" 不存在`);
    if (branch.projectId !== run.projectId) {
      throw new Error(`DeploymentRun project mismatch: ${run.projectId} != ${branch.projectId}`);
    }
    this.state.deploymentRuns[run.id] = run;
    if (intent) {
      if (intent.runId !== run.id || intent.operationId !== run.operationId || intent.generation !== run.operationGeneration) {
        delete this.state.deploymentRuns[run.id];
        throw new Error('Deployment intent does not match run identity');
      }
      (this.state.deploymentIntents ||= {})[run.id] = intent;
    }
    branch.lastDeploymentRunId = run.id;
    delete branch.previewRunReceipt;
    const rotated = this.pruneDeploymentRuns(run.projectId);
    // 项目内另一条分支的最新部署可能刚好被挤出历史，需要一起落盘。
    this.save([
      { kind: 'deploymentRuns', id: run.id },
      { kind: 'branches', id: run.branchId },
      ...rotated,
    ]);
    return run;
  }

  /**
   * 删掉某条分支名下全部部署 run。
   *
   * removeBranch / removeProject 不动 run 账本（主实例上 run 是审计证据，分支没了也要留），
   * 但预览实例换镜像时旧镜像的分支整体退场，run 若留着，同 id 的新 run 会被「已存在」跳过，
   * 旧记录一直挂在重建出来的项目下（Codex P2）。删除检测靠 id 集，单实体 hint 足够覆盖。
   */
  removeDeploymentRunsForBranch(branchId: string): number {
    const ids = Object.values(this.state.deploymentRuns || {}).filter((run) => run.branchId === branchId).map((run) => run.id);
    for (const id of ids) { delete this.state.deploymentRuns?.[id]; delete this.state.deploymentIntents?.[id]; }
    const hints: StateSaveHint[] = [];
    if (ids.length) hints.push({ kind: 'deploymentRuns', id: ids[0] });
    const branch = this.state.branches[branchId];
    if (branch?.previewRunReceipt) {
      delete branch.previewRunReceipt;
      hints.push({ kind: 'branches', id: branchId });
    }
    if (hints.length) this.save(hints);
    return ids.length;
  }

  getDeploymentRun(id: string): DeploymentRun | undefined {
    return this.state.deploymentRuns?.[id];
  }

  /** 仅供执行恢复读取，不通过公开 run 投影暴露。 */
  getDeploymentIntents(): PersistedDeploymentIntent[] {
    return Object.values(this.state.deploymentIntents || {});
  }

  getDeploymentIntentKeyDirectory(): string {
    return path.dirname(this.filePath);
  }

  replaceQueuedDeploymentIntent(previous: PersistedDeploymentIntent, next: PersistedDeploymentIntent): void {
    const id = previous.runId;
    if (next.runId !== id || this.state.deploymentRuns?.[id]?.status !== 'queued'
      || this.state.deploymentIntents?.[id] !== previous) throw new Error('Deployment intent no longer current');
    this.state.deploymentIntents[id] = next;
    this.save([{ kind: 'deploymentRuns', id }]);
  }

  getDeploymentRunForOperation(operationId: string, generation: number): DeploymentRun | undefined {
    // 写操作关联读取无需生成、过滤和排序整份历史列表。
    for (const id in this.state.deploymentRuns || {}) {
      const run = this.state.deploymentRuns![id];
      if (run.operationId === operationId && run.operationGeneration === generation) return run;
    }
    return undefined;
  }

  getDeploymentRuns(filters: { projectId?: string; branchId?: string; status?: DeploymentRun['status'] } = {}): DeploymentRun[] {
    return Object.values(this.state.deploymentRuns || {})
      .filter((run) => !filters.projectId || run.projectId === filters.projectId)
      .filter((run) => !filters.branchId || run.branchId === filters.branchId)
      .filter((run) => !filters.status || run.status === filters.status)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /**
   * 部署 run 的事件 append / 状态迁移 / 心跳都走这里（DeploymentRunService），
   * 是 mongo-split 存储层最高频的写路径。契约：mutate 回调**只允许**改这个
   * run 自身 —— save 带的实体级 hint 依赖这一点做增量持久化。
   */
  updateDeploymentRun(id: string, mutate: (run: DeploymentRun) => void): DeploymentRun {
    const run = this.state.deploymentRuns?.[id];
    if (!run) throw new Error(`DeploymentRun not found: ${id}`);
    mutate(run);
    if (run.status === 'running' || run.status === 'failed' || run.status === 'cancelled') delete this.state.deploymentIntents?.[id];
    this.save([{ kind: 'deploymentRuns', id }]);
    return run;
  }

  private pruneDeploymentRuns(projectId: string): StateSaveHint[] {
    const rotated: StateSaveHint[] = [];
    const runs = Object.values(this.state.deploymentRuns || {})
      .filter((run) => run.projectId === projectId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    let overflow = runs.length - MAX_DEPLOYMENT_RUNS_PER_PROJECT;
    if (overflow <= 0) return rotated;
    for (const run of runs) {
      if (overflow <= 0) break;
      if (this.criticalDeploymentRunReferences.has(run.id)) continue;
      if (run.status !== 'running' && run.status !== 'failed' && run.status !== 'cancelled') continue;
      const branch = this.state.branches[run.branchId];
      if (branch?.lastDeploymentRunId === run.id && branch.projectId === projectId
        && run.versionId && branch.currentVersionId === run.versionId && run.status === 'running') {
        const { id, branchId, versionId, status, phase, finishedAt } = run;
        branch.previewRunReceipt = { id, projectId, branchId, versionId, status, phase, finishedAt };
        rotated.push({ kind: 'branches', id: branchId });
      }
      delete this.state.deploymentRuns?.[run.id];
      delete this.state.deploymentIntents?.[run.id];
      overflow -= 1;
    }
    return rotated;
  }

  // ── Deployment versions（不可变部署产物）──

  addDeploymentVersion(version: DeploymentVersion): DeploymentVersion {
    if (!this.state.deploymentVersions) this.state.deploymentVersions = {};
    if (this.state.deploymentVersions[version.id]) {
      throw new Error(`DeploymentVersion already exists: ${version.id}`);
    }
    const branch = this.state.branches[version.branchId];
    if (!branch) throw new Error(`分支 "${version.branchId}" 不存在`);
    if (branch.projectId !== version.projectId) {
      throw new Error(`DeploymentVersion project mismatch: ${version.projectId} != ${branch.projectId}`);
    }
    this.state.deploymentVersions[version.id] = version;
    this.pruneDeploymentVersions(version.projectId, version.id);
    // prune 的删除靠 id 集检测，单实体 hint 足够覆盖。
    this.save([{ kind: 'deploymentVersions', id: version.id }]);
    return version;
  }

  getDeploymentVersion(id: string): DeploymentVersion | undefined {
    return this.state.deploymentVersions?.[id];
  }

  getDeploymentVersions(filters: { projectId?: string; branchId?: string; commitSha?: string } = {}): DeploymentVersion[] {
    return Object.values(this.state.deploymentVersions || {})
      .filter((version) => !filters.projectId || version.projectId === filters.projectId)
      .filter((version) => !filters.branchId || version.branchId === filters.branchId)
      .filter((version) => !filters.commitSha || version.commitSha === filters.commitSha)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * addedVersionId 必须显式保护：调用方拿到返回值之后才会把它写进分支和部署记录，
   * 清理发生的这一刻它还没有任何引用。旧版本全部在用时，它就是唯一可删的那条，
   * 分支随后会指向一条不存在的版本（2026-12-02，102 条分支里有 14 条如此）。
   */
  private pruneDeploymentVersions(projectId: string, addedVersionId: string): void {
    const versions = Object.values(this.state.deploymentVersions || {})
      .filter((version) => version.projectId === projectId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let overflow = versions.length - MAX_DEPLOYMENT_VERSIONS_PER_PROJECT;
    if (overflow <= 0) return;
    const protectedIds = new Set([
      addedVersionId,
      ...Object.values(this.state.branches).map((branch) => branch.currentVersionId).filter(Boolean),
      // 复制集成员可以长期运行历史版本；隔离数据库、提升为主版本时都要再读这条记录。
      ...Object.values(this.state.branches).flatMap((branch) => Object.values(branch.replicaSets || {}))
        .flatMap((set) => (set.members || []).map((member) => member.versionId)),
      ...Object.values(this.state.deploymentRuns || {}).map((run) => run.versionId).filter(Boolean),
      ...this.getReleaseBatches(projectId).map(batch => batch.versionId),
    ]);
    for (const version of versions) {
      if (overflow <= 0) break;
      if (protectedIds.has(version.id)) continue;
      delete this.state.deploymentVersions?.[version.id];
      overflow -= 1;
    }
  }

  appendLog(branchId: string, log: OperationLog): void {
    if (!this.state.logs[branchId]) {
      this.state.logs[branchId] = [];
    }
    this.state.logs[branchId].push(log);
    if (this.state.logs[branchId].length > MAX_LOGS_PER_BRANCH) {
      this.state.logs[branchId] = this.state.logs[branchId].slice(-MAX_LOGS_PER_BRANCH);
    }
  }

  getLogs(branchId: string): OperationLog[] {
    return this.state.logs[branchId] || [];
  }

  appendContainerLogArchive(branchId: string, entry: Omit<ContainerLogArchiveEntry, 'id' | 'branchId' | 'capturedAt' | 'sha256' | 'byteLength' | 'lineCount'> & {
    capturedAt?: string;
    logs: string;
  }): ContainerLogArchiveEntry {
    if (!this.state.containerLogArchives) this.state.containerLogArchives = {};
    if (!this.state.containerLogArchives[branchId]) {
      this.state.containerLogArchives[branchId] = [];
    }
    const capturedAt = entry.capturedAt || new Date().toISOString();
    const logs = entry.logs || '';
    const archived: ContainerLogArchiveEntry = {
      ...entry,
      // 并发采集可在同一毫秒完成，归档窗口满后长度也不变。旧存储还会截断长键。
      id: crypto.randomUUID(),
      branchId,
      capturedAt,
      sha256: crypto.createHash('sha256').update(logs).digest('hex'),
      byteLength: Buffer.byteLength(logs, 'utf8'),
      lineCount: logs ? logs.split(/\r?\n/).length : 0,
      logs,
    };
    this.state.containerLogArchives[branchId].push(archived);
    this.state.containerLogArchives[branchId] = trimArchiveList(this.state.containerLogArchives[branchId]);
    return archived;
  }

  getContainerLogArchives(branchId: string): ContainerLogArchiveEntry[] {
    return (this.state.containerLogArchives || {})[branchId] || [];
  }

  removeLogs(branchId: string): void {
    delete this.state.logs[branchId];
  }

  // ── Scheduler (warm-pool) runtime override ──
  //
  // Mirror of the `schedulerEnabledOverride` field in CdsState. Returns
  // undefined when the user has never toggled the UI switch (the backend
  // then falls back to config.scheduler.enabled from cds.config.json).
  getSchedulerEnabledOverride(): boolean | undefined {
    return this.state.schedulerEnabledOverride;
  }

  setSchedulerEnabledOverride(value: boolean | undefined): void {
    if (value === undefined) {
      delete this.state.schedulerEnabledOverride;
    } else {
      this.state.schedulerEnabledOverride = value;
    }
  }

  // Idle-timeout override (seconds). Mirrors the enabled override above so
  // the Dashboard can tune idleTTLSeconds without editing cds.config.json.
  getSchedulerIdleTTLOverride(): number | undefined {
    return this.state.schedulerIdleTTLOverride;
  }

  setSchedulerIdleTTLOverride(value: number | undefined): void {
    if (value === undefined) {
      delete this.state.schedulerIdleTTLOverride;
    } else {
      this.state.schedulerIdleTTLOverride = value;
    }
  }

  // Hot-pool cap override. Same persistence semantics as the two above.
  getSchedulerMaxHotOverride(): number | undefined {
    return this.state.schedulerMaxHotOverride;
  }

  getImageRetentionCursor(): string | undefined { return this.state.imageRetentionCursor; }
  setImageRetentionCursor(image: string): void { this.state.imageRetentionCursor = image; }

  setSchedulerMaxHotOverride(value: number | undefined): void {
    if (value === undefined) {
      delete this.state.schedulerMaxHotOverride;
    } else {
      this.state.schedulerMaxHotOverride = value;
    }
  }

  // ── 全局构建并发上限（build-gate，系统级）──
  // 2026-07-16：运行时可调，随 CdsState 持久化跨重启生效；env
  // CDS_MAX_CONCURRENT_BUILDS 在 build-gate 读取端仍优先于本值。
  getMaxConcurrentBuilds(): number | undefined {
    return this.state.maxConcurrentBuilds;
  }

  setMaxConcurrentBuilds(value: number | undefined): void {
    if (value === undefined) {
      delete this.state.maxConcurrentBuilds;
    } else {
      this.state.maxConcurrentBuilds = value;
    }
  }

  // ── Janitor runtime override ──
  //
  // Mirrors scheduler override semantics: Dashboard writes these fields to
  // state so global expiry settings survive CDS restarts.
  getHostCapacitySamplingEnabled(): boolean { return this.state.hostCapacitySamplingEnabled === true; }
  setHostCapacitySamplingEnabled(enabled: boolean): void {
    this.state.hostCapacitySamplingEnabled = enabled; this.save();
  }
  async updateHostCapacitySamplingEnabled(enabled: boolean): Promise<void> {
    const previous = this.state.hostCapacitySamplingEnabled;
    try { this.setHostCapacitySamplingEnabled(enabled); await this.flush(); }
    catch (error) {
      if (previous === undefined) delete this.state.hostCapacitySamplingEnabled;
      else this.state.hostCapacitySamplingEnabled = previous;
      // Restore the live snapshot and best-effort compensate an unknown ACK.
      // A later unrelated save must never commit the rejected candidate.
      try { this.save(); await this.flush(); } catch {}
      throw error;
    }
  }


  getJanitorEnabledOverride(): boolean | undefined {
    return this.state.janitorEnabledOverride;
  }

  setJanitorEnabledOverride(value: boolean | undefined): void {
    if (value === undefined) {
      delete this.state.janitorEnabledOverride;
    } else {
      this.state.janitorEnabledOverride = value;
    }
  }

  getJanitorWorktreeTTLOverride(): number | undefined {
    return this.state.janitorWorktreeTTLOverride;
  }

  setJanitorWorktreeTTLOverride(value: number | undefined): void {
    if (value === undefined) {
      delete this.state.janitorWorktreeTTLOverride;
    } else {
      this.state.janitorWorktreeTTLOverride = value;
    }
  }

  // ── Projects (P4 Part 1: read-only list, Part 2 adds mutation) ──

  /**
   * Returns the full projects list. Fresh installs intentionally start
   * empty; the legacy default project is only created when real pre-P4
   * data exists and needs an owner.
   */
  getProjects(): Project[] {
    return this.state.projects || [];
  }

  /**
   * Look up a project by id, falling back to slug when id miss. Returns
   * undefined when neither matches.
   *
   * Bug AD-residual fix (2026-05-10): widget script + 部分外部调用方习惯把
   * project slug(`prd-agent` / `mdimp`)塞进 `:id` 路径段,例如
   * `GET /api/projects/mdimp` —— 仓库名/分支预览域名都用 slug,实际写库的
   * project.id 是随机后缀(`defd4695ab5f`)。PR #583 已经把入口路由的过滤白
   * 名单放宽到 id || slug,但下游 `state.getProject(idOrSlug)` 自身仍只按 id
   * 精确匹配,导致 routes 拿到 slug 后在 state 层第二次落地依然 404。
   *
   * 这里把 slug 当成 fallback:先按 id 精确匹配(O(1)语义,99% 调用走这条),
   * 没有再按 slug 大小写不敏感扫描。slug 在 state 内部全局唯一(addProject
   * 已 enforce),所以最多匹配一条,语义不歧义。
   */
  getProject(idOrSlug: string): Project | undefined {
    if (!idOrSlug) return undefined;
    const projects = this.state.projects || [];
    const byId = projects.find((p) => p.id === idOrSlug);
    if (byId) return byId;
    const lc = idOrSlug.toLowerCase();
    return projects.find((p) => projectHistoricalSlugs(p).includes(lc));
  }

  /**
   * Find the "legacy default" project — STRICT 版本：只返回 legacyFlag === true 的
   * 项目（由 migrateProjects 显式标记）。其它候选不做兜底，保持单测约定的"普通
   * 项目不会被识别为 legacy"语义。
   *
   * 用于：项目路由 fallback（GET /projects/legacy）、addProject 时检查重复 legacy。
   * 不要用作 orphan projectId 的回收目标 — 那个走 resolveOrphanFallbackProjectId。
   */
  getLegacyProject(): Project | undefined {
    return (this.state.projects || []).find((p) => p.legacyFlag === true);
  }

  /**
   * 给 orphan projectId 找回收目标。比 getLegacyProject 宽松：
   *   1. legacyFlag === true 的项目
   *   2. id === 'default' 的项目（早期 migration 没设 flag）
   *   3. 单项目 CDS：直接返回那唯一项目（覆盖手动 rename 后 flag 丢失的场景，
   *      如 noroenrn.com 把 default 重命名为 legacy 后老分支 projectId='default' 成孤儿）
   * 都没匹配返回 undefined（caller 应保留原值不做 retarget）。
   *
   * 跟 getLegacyProject 区分开是因为单测明确约定：随便建一个非 legacy 项目
   * 不应该被识别为 legacy（state-projects.test.ts:98）。但 orphan 回收
   * 需要更宽容才能修复线上数据。
   */
  private resolveOrphanFallbackProject(): Project | undefined {
    const projects = this.state.projects || [];
    const flagged = projects.find((p) => p.legacyFlag === true);
    if (flagged) return flagged;
    const idDefault = projects.find((p) => p.id === 'default');
    if (idDefault) return idDefault;
    if (projects.length === 1) return projects[0];
    return undefined;
  }

  /**
   * Pick the project that logically owns `autoRepoRoot` (the CDS
   * `config.repoRoot` used by the subdomain proxy auto-build path).
   *
   * This resolver is the SSOT for "which project should a bare branch
   * slug be attributed to". Hard-coding `projectId='default'` bit us
   * after `legacy-cleanup/rename-default` flipped the default project
   * over to a real id — subsequent auto-build hits would mint orphan
   * entries pointing at the now-missing `default` project, surfacing as
   * "加载项目失败 HTTP 404" on the settings page and a permanent
   * "检测到遗留 default" banner. Priority:
   *
   *   1. A project flagged `legacyFlag=true` (pre-rename state).
   *   2. A project whose explicit `repoPath` equals `autoRepoRoot`.
   *   3. A project with no `repoPath` at all (implicit single-repo
   *      default — this is the shape a migrated-but-not-linked
   *      project takes post-rename).
   *   4. The only project in existence.
   *
   * Returns `undefined` when the choice is ambiguous — multiple
   * projects with the same `repoPath` (round-6 PR #498 review fix:
   * step 2 used to silently first-match), OR multiple projects all
   * leaving repoPath unset (round-4 fix to step 3). Callers MUST
   * refuse to auto-create an entry in those cases rather than
   * orphaning / misattributing.
   */
  resolveProjectForAutoBuild(autoRepoRoot: string): Project | undefined {
    const all = this.getProjects();
    const legacy = this.getLegacyProject();
    if (legacy) return legacy;
    // Step 2: explicit repoPath match. Same ambiguity rule as step 3 —
    // multiple projects pointing at the same path can't be disambiguated.
    const byRepoPath = all.filter((p) => p.repoPath === autoRepoRoot);
    if (byRepoPath.length === 1) return byRepoPath[0];
    if (byRepoPath.length > 1) return undefined;
    // Step 3: implicit single-repo default — only resolve if exactly
    // ONE project leaves repoPath unset, otherwise the choice is
    // ambiguous and we punt to the caller.
    const noRepoPath = all.filter((p) => !p.repoPath);
    if (noRepoPath.length === 1) return noRepoPath[0];
    if (noRepoPath.length > 1) return undefined;
    // Step 4: degenerate fallback — only one project total.
    return all.length === 1 ? all[0] : undefined;
  }

  /**
   * Add a new project. Will be used by P4 Part 2 when the real
   * `POST /api/projects` endpoint is wired up. Part 1 only ships the
   * method (no HTTP surface) so tests can exercise the storage layer
   * without waiting for Part 2's route work.
   */
  addProject(project: Project, context: ProjectIdentityActor = { actor: 'unknown' }): void {
    if (Object.hasOwn(project, 'aliasSlug')) {
      if (!project.mirror) throw new Error('项目只保留一个 slug，不接受 aliasSlug 字段');
      project = importLegacyProjectSlug(project);
    }
    if (!this.state.projects) this.state.projects = [];
    if (this.state.projects.some((p) => p.id === project.id)) {
      throw new Error(`Project with id '${project.id}' already exists`);
    }
    if (this.state.projects.some(p => projectReservedIdentifiers(p).includes(project.id))) {
      throw new Error(`Project id '${project.id}' is reserved by an existing project`);
    }
    if (this.state.projects.some((p) => projectReservedIdentifiers(p).includes(project.slug))) {
      throw new Error(`Project with slug '${project.slug}' already exists`);
    }
    if (!project.mirror || !project.identityHistory?.length) {
      project.identityHistory = [identityRecord(project, project.mirror ? 'baseline' : 'created', context)];
    }
    if (githubExpressLocked(project)) {
      project = { ...project };
      this.normalizeLockedDefaults(project);
    }
    this.state.projects.push(project);
    const granted = this.grantNewProject(project);
    this.save(granted ? [{ kind: 'projects', id: project.id }, ...HINT_GLOBAL] : [{ kind: 'projects', id: project.id }]);
  }

  /** Materialize ordinary grants so sessions, devices and revocations share one decision. */
  private grantNewProject(project: Project): boolean {
    if (!supportsHumanProjectGrant(project)) return false;
    let changed = false;
    for (const principal of this.getPrincipals()) {
      if (principal.kind !== 'human' || !principal.id.startsWith('human:')) continue;
      const recovery = this.getHumanAccessRecoveries()[principal.id];
      const prior = recovery?.mode === 'grants' ? recovery.principal?.futureProjectGrant : undefined;
      const policy = principal.futureProjectGrant;
      if (!policy && !prior) continue;
      const grant: ProjectGrant = {
        id: `pg_${crypto.randomBytes(6).toString('hex')}`, principalId: principal.id,
        projectId: project.id, origin: 'approved', automatic: true, grantedAt: new Date().toISOString(),
        grantedBy: policy?.grantedBy ?? prior?.grantedBy,
      };
      // If a concurrent edit is interrupted, the saved pre-edit policy applies to this project too.
      if (prior) recovery.grants.push({ ...grant, grantedBy: prior.grantedBy });
      this.state.projectGrants ??= [];
      if (policy) this.state.projectGrants.push(grant);
      changed = true;
    }
    return changed;
  }

  // ── 容器清理墓碑（项目删除异步清理的持久化意图，见 types.ts 注释）──

  static readonly CONTAINER_TEARDOWN_TOMBSTONES_MAX = 200;

  addContainerTeardownTombstones(items: ContainerTeardownTombstone[]): void {
    if (!items.length) return;
    const list = this.state.pendingContainerTeardowns || [];
    for (const item of items) {
      const existing = list.find((t) => t.containerName === item.containerName);
      if (existing) {
        // 同名重复墓碑取**较新的** requestedAt：旧时间戳会把当前这次真正要删的
        // 容器误判成「后继项目的新容器」而放生。
        existing.requestedAt = item.requestedAt;
        existing.projectId = item.projectId;
        continue;
      }
      list.push(item);
    }
    // ring-buffer 上限：墓碑是补偿意图不是审计账本，防极端情况下无限膨胀。
    // 但**绝不截掉本批刚写入的墓碑**（Codex P2：单次删除 >200 容器时旧实现会
    // 把当前批次的头部挤掉，且删的是最后一个项目时再无人补偿）——只淘汰
    // 历史遗留条目，本批超限就整批保留。
    const justAdded = new Set(items.map((i) => i.containerName));
    while (list.length > StateService.CONTAINER_TEARDOWN_TOMBSTONES_MAX) {
      const idx = list.findIndex((t) => !justAdded.has(t.containerName));
      if (idx === -1) break;
      list.splice(idx, 1);
    }
    this.state.pendingContainerTeardowns = list;
    this.save(HINT_GLOBAL);
  }

  getContainerTeardownTombstones(): ContainerTeardownTombstone[] {
    return [...(this.state.pendingContainerTeardowns || [])];
  }

  /** 明确删除意图的网络清理台账；不能靠扫描名字猜项目归属。 */
  addNetworkTeardowns(networks: Array<{ name: string; projectId: string }>): void {
    const list = this.state.pendingNetworkTeardowns ||= [];
    for (const item of networks) {
      if (!list.some(n => n.name === item.name && n.projectId === item.projectId)) list.push(item);
    }
    this.save(HINT_GLOBAL);
  }

  getNetworkTeardowns(): Array<{ name: string; projectId: string }> {
    return [...(this.state.pendingNetworkTeardowns || [])];
  }

  removeNetworkTeardown(name: string, projectId: string): void {
    this.state.pendingNetworkTeardowns = (this.state.pendingNetworkTeardowns || [])
      .filter(n => n.name !== name || n.projectId !== projectId);
    this.save(HINT_GLOBAL);
  }

  /**
   * 已删项目的 worktree 桶墓碑（Codex PR #1275 三轮 P2）。
   *
   * 删项目不删磁盘上的 worktree 目录，而孤儿对账为了不误删「迁移自扁平布局的遗留
   * worktree」只在已知项目桶下枚举 —— 项目 id 一消失，那个桶就永远进不去了，里面
   * 已经无人认领的 worktree 从此不可回收。墓碑保住桶的身份，等里面清空再自动摘除。
   * 与容器墓碑同理，必须**先于** removeProject 落库。
   */
  addDeletedProjectWorktreeBucket(projectId: string): void {
    const id = (projectId || '').trim();
    if (!id) return;
    const list = this.state.deletedProjectWorktreeBuckets || [];
    if (list.some((t) => t.projectId === id)) return;
    list.push({ projectId: id, requestedAt: new Date().toISOString() });
    // 与容器墓碑同样的 ring-buffer 上限，防极端情况下无限膨胀；本次写入不被挤掉。
    while (list.length > StateService.CONTAINER_TEARDOWN_TOMBSTONES_MAX) {
      const idx = list.findIndex((t) => t.projectId !== id);
      if (idx === -1) break;
      list.splice(idx, 1);
    }
    this.state.deletedProjectWorktreeBuckets = list;
    this.save(HINT_GLOBAL);
  }

  getDeletedProjectWorktreeBuckets(): DeletedProjectWorktreeTombstone[] {
    return [...(this.state.deletedProjectWorktreeBuckets || [])];
  }

  /** 桶里已经没有 worktree 了 → 摘墓碑（对账不必再进这个桶）。 */
  removeDeletedProjectWorktreeBucket(projectId: string): void {
    const list = this.state.deletedProjectWorktreeBuckets;
    if (!list?.length) return;
    this.state.deletedProjectWorktreeBuckets = list.filter((t) => t.projectId !== projectId);
    if (this.state.deletedProjectWorktreeBuckets.length === 0) {
      delete this.state.deletedProjectWorktreeBuckets;
    }
    this.save(HINT_GLOBAL);
  }

  /** 共享实例隔离库待清理台账（Codex 第二十五轮 P1）：drop 失败入队，收敛循环重试。 */
  addPendingReplicaDbDrop(item: { snapshot: ReplicaDbSnapshot; projectId: string; requestedAt: string }): void {
    const list = this.state.pendingReplicaDbDrops || [];
    if (!list.some((x) => x.snapshot.dbName === item.snapshot.dbName && x.snapshot.infraContainer === item.snapshot.infraContainer)) {
      list.push(item);
    }
    this.state.pendingReplicaDbDrops = list;
    this.save(HINT_GLOBAL);
  }

  getPendingReplicaDbDrops(): Array<{ snapshot: ReplicaDbSnapshot; projectId: string; requestedAt: string }> {
    return [...(this.state.pendingReplicaDbDrops || [])];
  }

  removePendingReplicaDbDrop(dbName: string, infraContainer: string): void {
    const list = this.state.pendingReplicaDbDrops;
    if (!list?.length) return;
    this.state.pendingReplicaDbDrops = list.filter((x) => !(x.snapshot.dbName === dbName && x.snapshot.infraContainer === infraContainer));
    if (this.state.pendingReplicaDbDrops.length === 0) delete this.state.pendingReplicaDbDrops;
    this.save(HINT_GLOBAL);
  }

  removeContainerTeardownTombstone(containerName: string): void {
    const list = this.state.pendingContainerTeardowns;
    if (!list?.length) return;
    this.state.pendingContainerTeardowns = list.filter((t) => t.containerName !== containerName);
    this.save(HINT_GLOBAL);
  }

  /**
   * Remove a project by id. The legacy default project cannot be
   * removed — it is the anchor for pre-P4 data and deleting it would
   * orphan every branch/profile/infra entry.
   *
   * P4 Part 17 (G8 fix): cascade-removes branches, build profiles,
   * infra services, and routing rules that belong to this project.
   * Container teardown still happens at the route layer (it needs
   * docker shell access); this method just keeps state.json clean.
   *
   * Returns a summary of what was removed so the caller (route) can
   * report it to the operator.
   */
  /**
   * 删项目的观察者：台账落库之后回调一次，拿到级联清理清单。存活监控用它立刻
   * 抹掉被删自定义监控的运行态台账——否则删项目响应回了 200，状态页还会把那条
   * 监控和它的故障挂到下一轮（单条删除路由已经是立即 forgetTarget，删项目得同款）。
   * 回调各自 try/catch，一个观察者抛了不影响删除结果。
   */
  onProjectRemoved(listener: (summary: ProjectRemovalSummary) => void): void {
    this.projectRemovedListeners.push(listener);
  }

  /**
   * 分支删除导致监控被级联清理时回调一次。
   *
   * 为什么用观察者而不是让调用方处理返回值：removeBranch 有 5 个调用点，散在
   * routes/branches、executor/routes、index 里，其中多数拿不到 uptimeMonitor 实例。
   * 逐个接必然漏一个，而漏掉的那个不会报错——只会让被删分支的监控继续被探测
   * （形状 2：链路只建一半）。一处触发、全局生效才接得住。
   */
  onUptimeMonitorsOrphaned(listener: (monitorIds: string[]) => void): void {
    this.orphanedMonitorListeners.push(listener);
  }

  isProjectRemovalConfirmed(id: string): boolean {
    return !this.getProject(id) && !this.projectRemovalWrites.has(id);
  }

  async waitForProjectRemoval(id: string): Promise<void> {
    if (!this.projectRemovalWrites.has(id)) return;
    const write = this.projectRemovalWrites.get(id);
    if (!write) throw new Error('项目删除尚未成功保存');
    await write;
  }

  removeProject(id: string): ProjectRemovalSummary {
    this.assertProjectStorageRemovalAllowed(id);
    if (!this.state.projects) {
      return { branches: [], buildProfiles: [], infraServices: [], routingRules: [], projectGrants: [], dbLedgerEntries: [], uptimeMonitors: [] };
    }
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) {
      return { branches: [], buildProfiles: [], infraServices: [], routingRules: [], projectGrants: [], dbLedgerEntries: [], uptimeMonitors: [] };
    }
    if (project.legacyFlag) {
      throw new Error('Cannot remove the legacy default project');
    }

    // ── Cascade collection (compute before mutating) ──
    // Use the explicit projectId match; we DO NOT want to also catch
    // entries with a missing projectId (those belong to the legacy
    // default project and must not be removed).
    const branchesToRemove = Object.values(this.state.branches || {})
      .filter((b) => b.projectId === id)
      .map((b) => b.id);
    const buildProfilesToRemove = (this.state.buildProfiles || [])
      .filter((p) => p.projectId === id)
      .map((p) => p.id);
    const infraServicesToRemove = (this.state.infraServices || [])
      .filter((s) => s.projectId === id && !isSystemInfraService(s))
      .map((s) => s.id);
    const routingRulesToRemove = (this.state.routingRules || [])
      .filter((r) => r.projectId === id)
      .map((r) => r.id);
    // 项目没了，指向它的授权也就不再授予任何东西 —— 但**吊销而不是删除**：
    // 权限总览只列未吊销的授权（所以界面上立刻消失），审计行按吊销留存期保留。
    // 少了这一步，删项目会在总览里留下一枚指向空气、连名字都显示不出来的授权。
    const projectGrantsToRevoke = (this.state.projectGrants || [])
      .filter((g) => g.projectId === id && !g.revokedAt)
      .map((g) => g.id);
    // 数据台账：项目没了，它的派生库记录也没有归属（视图按 projectId 过滤，留着只会成为
    // 谁也看不到、却仍指向容器 / 备份文件的幽灵行）。承载库的容器由路由层按墓碑拆除。
    const dbLedgerToRemove = (this.state.dbLedger || [])
      .filter((e) => e.projectId === id)
      .map((e) => e.id);
    // 挂在这个项目名下的自定义监控一起删：留下来会带着一个不存在的 projectId
    // 继续每轮往外发探测，而且没有任何项目级凭据能再管它（Codex PR #1514 第五轮 P2）。
    // 系统级（projectId 为空）的不动。
    const uptimeMonitorsToRemove = Object.values(this.state.uptimeMonitors || {})
      .filter((m) => m.projectId === id)
      .map((m) => m.id);

    // 仅保存本项目级联会修改的记录；失败恢复不能覆盖等待期间其他项目的写入。
    const snapshot = structuredClone({
      project,
      branches: branchesToRemove.map(bid => this.state.branches[bid]),
      logs: Object.fromEntries(branchesToRemove.filter(bid => this.state.logs[bid]).map(bid => [bid, this.state.logs[bid]])),
      buildProfiles: (this.state.buildProfiles || []).filter(p => p.projectId === id),
      infraServices: (this.state.infraServices || []).filter(p => infraServicesToRemove.includes(p.id)),
      routingRules: (this.state.routingRules || []).filter(p => p.projectId === id),
      grants: (this.state.projectGrants || []).filter(p => projectGrantsToRevoke.includes(p.id)),
      dbLedger: (this.state.dbLedger || []).filter(p => p.projectId === id),
      monitors: uptimeMonitorsToRemove.map(mid => this.state.uptimeMonitors![mid]),
      monitorSubscriptions: uptimeMonitorsToRemove.map(mid => ({ targetId: customProbeTargetId({ id: mid }), value: this.state.monitorSubscriptions?.[customProbeTargetId({ id: mid })] })),
      monitorNotifications: uptimeMonitorsToRemove.map(mid => {
        const targetId = customProbeTargetId({ id: mid });
        const settings = this.state.monitorNotifications;
        return { targetId, override: settings?.overrides?.[targetId], mutedUntil: settings?.mutedUntil?.[targetId], acknowledgedAt: settings?.acknowledgedAt?.[targetId] };
      }),
      customEnv: this.state.customEnv?.[id],
    });
    let restored = false;
    const rollback = () => {
      if (restored) return;
      restored = true;
      const restore = <T extends { id: string }>(current: T[], previous: T[]): T[] =>
        [...current, ...previous.filter(p => !current.some(c => c.id === p.id))];
      this.state.projects = restore(this.state.projects || [], [snapshot.project]);
      this.state.buildProfiles = restore(this.state.buildProfiles || [], snapshot.buildProfiles);
      const restoredOwner = this.getProject(snapshot.project.id);
      if (restoredOwner) this.normalizeLockedDefaults(restoredOwner);
      this.state.infraServices = restore(this.state.infraServices || [], snapshot.infraServices);
      this.state.routingRules = restore(this.state.routingRules || [], snapshot.routingRules);
      this.state.dbLedger = restore(this.state.dbLedger || [], snapshot.dbLedger);
      for (const b of snapshot.branches) this.state.branches[b.id] ??= b;
      for (const [bid, logs] of Object.entries(snapshot.logs)) this.state.logs[bid] ??= logs;
      for (const m of snapshot.monitors) (this.state.uptimeMonitors ??= {})[m.id] ??= m;
      for (const previous of snapshot.monitorSubscriptions) {
        if (previous.value) (this.state.monitorSubscriptions ??= {})[previous.targetId] ??= previous.value;
      }
      for (const previous of snapshot.monitorNotifications) {
        if (previous.override === undefined && previous.mutedUntil === undefined && previous.acknowledgedAt === undefined) continue;
        const settings = this.state.monitorNotifications ??= {};
        if (previous.override !== undefined) (settings.overrides ??= {})[previous.targetId] ??= previous.override;
        if (previous.mutedUntil !== undefined) (settings.mutedUntil ??= {})[previous.targetId] ??= previous.mutedUntil;
        if (previous.acknowledgedAt !== undefined) (settings.acknowledgedAt ??= {})[previous.targetId] ??= previous.acknowledgedAt;
      }
      if (snapshot.customEnv) this.state.customEnv[id] ??= snapshot.customEnv;
      for (const previous of snapshot.grants) {
        const current = this.state.projectGrants?.find(g => g.id === previous.id);
        if (current?.revokedBy === 'system:project-deleted') {
          current.revokedAt = previous.revokedAt;
          current.revokedBy = previous.revokedBy;
        }
      }
      // 排队中的失败快照也必须由恢复态覆盖，防止之后无关保存提交失败的删除。
      try { this.save(); } catch { /* 原持久化故障交还调用方；内存保持可重试。 */ }
    };
    const summary: ProjectRemovalSummary = {
      uptimeMonitors: uptimeMonitorsToRemove,
      branches: branchesToRemove,
      buildProfiles: buildProfilesToRemove,
      infraServices: infraServicesToRemove,
      routingRules: routingRulesToRemove,
      projectGrants: projectGrantsToRevoke,
      dbLedgerEntries: dbLedgerToRemove,
    };

    try {
      // 变更前标记未确认删除，覆盖保存与异步落盘失败。
      this.projectRemovalWrites.set(id, undefined);
      // ── Cascade mutate ──
      for (const bid of branchesToRemove) {
        delete this.state.branches[bid];
        // Also drop any operation logs tied to this branch — reuse the
        // existing removeLogs() helper which knows the storage layout.
        this.removeLogs(bid);
      }
      if (this.state.buildProfiles) {
        this.state.buildProfiles = this.state.buildProfiles.filter((p) => p.projectId !== id);
      }
      if (this.state.infraServices) {
        this.state.infraServices = this.state.infraServices.filter(
          (s) => s.projectId !== id || isSystemInfraService(s),
        );
      }
      if (this.state.routingRules) {
        this.state.routingRules = this.state.routingRules.filter((r) => r.projectId !== id);
      }
      // Drop this project's customEnv scope too so a deleted project doesn't
      // leave behind a dangling bucket that would revive on re-create with
      // the same id. _global is never removed.
      this.dropCustomEnvScope(id);
      for (const grant of this.state.projectGrants || []) {
        if (grant.projectId === id && !grant.revokedAt) {
          grant.revokedAt = new Date().toISOString();
          grant.revokedBy = 'system:project-deleted';
        }
      }

      if (this.state.dbLedger) {
        this.state.dbLedger = this.state.dbLedger.filter((e) => e.projectId !== id);
      }
      for (const mid of uptimeMonitorsToRemove) this.deleteUptimeMonitorState(mid);

      this.state.projects = this.state.projects.filter((p) => p.id !== id);
      this.save();
      const write = this.flush().catch(async err => { rollback(); await this.flush(); throw err; });
      this.projectRemovalWrites.set(id, write);
      void write.then(() => {
        if (this.projectRemovalWrites.get(id) === write) this.projectRemovalWrites.delete(id);
        for (const listener of this.projectRemovedListeners) {
          try { listener(summary); } catch (err) { console.warn(`[state] 删项目观察者异常：${(err as Error).message}`); }
        }
      }, () => { /* 保留未确认记录，不把失败的删除解释成成功归档。 */ });

    } catch (err) { rollback(); throw err; }

    return summary;
  }

  /**
   * Patch an existing project's mutable fields. Used by future rename /
   * description-edit UI in P4 Part 2, and by P4 Part 18 (G1) to record
   * the async clone lifecycle (repoPath / cloneStatus / cloneError).
   */
  updateProject(
    id: string,
    updates: Partial<
      Pick<
        Project,
        | 'name'
        | 'aliasName'
        | 'previewAddresses'
        | 'previewAddressAudit'
        | 'monitoringInspections'
        | 'slug'
        | 'description'
        | 'deliveryMode'
        | 'managedSpec'
        | 'managedProfiles'
        | 'managedPlanUpdatedAt'
        | 'gitRepoUrl'
        | 'githubCredentialUserId'
        | 'gitDefaultBranch'
        | 'repoPath'
        | 'cloneStatus'
        | 'cloneError'
        | 'githubRepoFullName'
        | 'githubInstallationId'
        | 'githubAutoDeploy'
        | 'githubLinkedAt'
        | 'githubBotPushFilterEnabled'
        | 'autoSmokeEnabled'
        | 'resourceChipDisplay'
        | 'composeYaml'
        | 'composeUpdatedAt'
        | 'composeVersion'
        | 'composeSource'
        | 'openDesignWorkspaceVersions'
        | 'productionHostedSso'
        | 'hostedSso'
      >
    >,
    context: ProjectIdentityActor = { actor: 'unknown' },
  ): void {
    if (!this.state.projects) return;
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const current = this.state.projects[idx];
    const next = {
      ...current,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    if (githubExpressLocked(current) && (!githubExpressLocked(next) || next.deliveryMode === 'managed'
      || next.gitRepoUrl !== current.gitRepoUrl || (Object.hasOwn(updates, 'defaultDeployModes')
        && !validExpressDefaults(this.getBuildProfilesForProject(id), next.defaultDeployModes)))) throw new GithubExpressError();
    if (identityChanged(current, next)) {
      const history = current.identityHistory?.length ? current.identityHistory : [
        identityRecord(current, 'baseline', { actor: 'system:history-baseline' }),
      ];
      next.identityHistory = [...history, identityRecord(next, 'changed', context, projectIdentitySnapshot(current))];
    }
    this.state.projects[idx] = next;
    this.save([{ kind: 'projects', id }]);
  }

  /** 恢复未确认保存的字段；后续身份版本和独立并发修改不被回退。 */
  restoreProjectSettingsUpdate(id: string, before: Project, applied: Project, fields: Array<keyof Project>, writtenProject: Project): boolean {
    const current = this.getProject(id);
    if (!current) return false;
    const ownsIdentity = current.identityHistory === applied.identityHistory;
    const identityFields = new Set<keyof Project>(['name', 'aliasName', 'slug', 'gitRepoUrl']);
    for (const key of fields) {
      if (identityFields.has(key) && !ownsIdentity) continue;
      if (current[key] !== applied[key]) continue;
      if (Object.hasOwn(before, key)) (current as unknown as Record<string, unknown>)[key] = before[key];
      else delete (current as unknown as Record<string, unknown>)[key];
    }
    if (ownsIdentity) {
      if (before.identityHistory) current.identityHistory = before.identityHistory;
      else delete current.identityHistory;
    }
    if (current === writtenProject && current.updatedAt === applied.updatedAt) current.updatedAt = before.updatedAt;
    this.save();
    return fields.every(key => JSON.stringify(current[key]) === JSON.stringify(before[key])) &&
      JSON.stringify(current.identityHistory) === JSON.stringify(before.identityHistory);
  }

  /**
   * 2026-06-23：暂停 / 恢复一个项目。暂停（paused=true）会冻结整个项目的
   * 自动部署 / 手动 deploy / reconciler 重试 / scheduler，调用方负责停止
   * 已运行的容器（走 /branches/:id/stop）。恢复（paused=false）清空暂停元数据，
   * 不自动重新部署。自动保存。返回更新后的 Project（找不到返回 undefined）。
   */
  setProjectPaused(
    id: string,
    paused: boolean,
    opts: { by?: string; reason?: string } = {},
  ): Project | undefined {
    if (!this.state.projects) return undefined;
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx < 0) return undefined;
    const current = this.state.projects[idx];
    const now = new Date().toISOString();
    const next: Project = {
      ...current,
      paused,
      pausedAt: paused ? now : undefined,
      pausedBy: paused ? (opts.by || 'unknown') : undefined,
      pauseReason: paused ? (opts.reason?.trim() || undefined) : undefined,
      updatedAt: now,
    };
    this.state.projects[idx] = next;
    this.save();
    return next;
  }

  /**
   * 写入项目的虚拟 cds-compose.yml（配置 SSOT，2026-05-29）。单调递增
   * composeVersion，记录来源。approve PendingImport / 手动编辑 / repo 同步
   * 三条路径都过这里，保证版本号和时间戳一致。返回写入后的新版本号。
   */
  setProjectCompose(
    projectId: string,
    yaml: string,
    source: 'import-approved' | 'manual-edit' | 'repo-sync',
  ): number | undefined {
    const project = this.getProject(projectId);
    if (!project) return undefined;
    const nextVersion = (project.composeVersion ?? 0) + 1;
    const now = new Date().toISOString();
    this.updateProject(project.id, {
      composeYaml: yaml,
      composeUpdatedAt: now,
      composeVersion: nextVersion,
      composeSource: source,
    });
    return nextVersion;
  }

  /**
   * Find a project linked to the given GitHub repository (case-insensitive
   * "owner/repo" match). Used by the webhook dispatcher when a `push` or
   * `check_run` event arrives — the repo full_name is the only identifier
   * GitHub gives us that stays stable across renames within an org.
   *
   * Returns undefined when no project is linked. A repo linked to multiple
   * projects shouldn't happen in practice (the link endpoint refuses that),
   * but this picks the first match defensively.
   */
  /**
   * 同一个仓库下的**全部**项目。
   *
   * 一个 git 仓库可以同时喂多个 CDS 项目（本仓库就是：主项目与自托管项目共用
   * 同一个 repo）。这才是「按仓库名找项目」的真实语义；只取第一个是历史遗留，
   * 它让第二个及以后的项目永远收不到 webhook 事件。
   *
   * 顺序沿用 projects 数组顺序，因此第一个元素与旧的
   * {@link findProjectByRepoFullName} 逐字节一致。
   */
  findProjectsByRepoFullName(repoFullName: string): Project[] {
    const needle = String(repoFullName || '').toLowerCase();
    if (!needle) return [];
    return (this.state.projects || []).filter(
      (p) => p.githubRepoFullName?.toLowerCase() === needle,
    );
  }

  /**
   * 单个项目版本。**只在语义确实是「任取一个」时用**（例如仅需要项目的
   * installation id 这类同仓库共享的信息）；凡是「这个仓库的每个项目都该
   * 收到」的场景，一律改用 {@link findProjectsByRepoFullName}。
   *
   * 内部委托给复数版，保证两者的匹配口径永远是同一份
   * （predicate-and-wiring-discipline 形状 3：同一个判断不许有两份实现）。
   */
  findProjectByRepoFullName(repoFullName: string): Project | undefined {
    return this.findProjectsByRepoFullName(repoFullName)[0];
  }

  /**
   * Patch the GitHub-related fields of a branch in-place. Separated from
   * `updateBranchMeta` because those fields are orthogonal (user-facing
   * vs system-managed) and we don't want a typo in the webhook handler
   * to accidentally null out user notes.
   */
  updateBranchGithubMeta(
    id: string,
    updates: {
      githubRepoFullName?: string;
      githubCommitSha?: string;
      lastPushAt?: string;
      githubSenderLogin?: string;
      githubSenderAvatarUrl?: string;
      githubCheckRunId?: number;
      githubInstallationId?: number;
      githubPrNumber?: number;
      githubPreviewCommentId?: number;
      // 2026-06-23 极速版（CI 预构建）状态字段
      ciImageStatus?: 'waiting' | 'ready' | 'failed';
      ciTargetSha?: string;
      ciWorkflowConclusion?: string;
      ciWorkflowRunUrl?: string;
      ciWaitingSince?: string;
      ciImageError?: string;
      ciDiagnosis?: BranchEntry['ciDiagnosis'];
      ciRunTiming?: BranchEntry['ciRunTiming'];
    },
  ): void {
    const branch = this.state.branches[id];
    if (!branch) return;
    // Use `in updates` rather than `!== undefined` so explicit
    // `{ githubCheckRunId: undefined }` can CLEAR a stamped field
    // (used by the orphan-reconciliation startup routine to drop stale
    // check-run ids after marking them as neutral on GitHub).
    if ('githubRepoFullName' in updates) branch.githubRepoFullName = updates.githubRepoFullName;
    if ('githubCommitSha' in updates) branch.githubCommitSha = updates.githubCommitSha;
    if ('lastPushAt' in updates) branch.lastPushAt = updates.lastPushAt;
    if ('githubSenderLogin' in updates) branch.githubSenderLogin = updates.githubSenderLogin;
    if ('githubSenderAvatarUrl' in updates) branch.githubSenderAvatarUrl = updates.githubSenderAvatarUrl;
    if ('githubCheckRunId' in updates) branch.githubCheckRunId = updates.githubCheckRunId;
    if ('githubInstallationId' in updates) branch.githubInstallationId = updates.githubInstallationId;
    if ('githubPrNumber' in updates) branch.githubPrNumber = updates.githubPrNumber;
    if ('githubPreviewCommentId' in updates) branch.githubPreviewCommentId = updates.githubPreviewCommentId;
    if ('ciImageStatus' in updates) branch.ciImageStatus = updates.ciImageStatus;
    if ('ciDiagnosis' in updates) branch.ciDiagnosis = updates.ciDiagnosis;
    else if ('ciImageStatus' in updates || 'ciTargetSha' in updates) branch.ciDiagnosis = null;
    if ('ciTargetSha' in updates) {
      if (branch.ciTargetSha !== updates.ciTargetSha) branch.ciRunTiming = undefined;
      branch.ciTargetSha = updates.ciTargetSha;
    }
    if ('ciRunTiming' in updates) branch.ciRunTiming = updates.ciRunTiming;
    if ('ciWorkflowConclusion' in updates) branch.ciWorkflowConclusion = updates.ciWorkflowConclusion;
    if ('ciWorkflowRunUrl' in updates) branch.ciWorkflowRunUrl = updates.ciWorkflowRunUrl;
    if ('ciWaitingSince' in updates) branch.ciWaitingSince = updates.ciWaitingSince;
    if ('ciImageError' in updates) branch.ciImageError = updates.ciImageError;
  }

  /**
   * 波3 配置树:写分支派生指针(derivedFrom*)。仅当尚未设置时写入(idempotent,
   * 不覆盖已有溯源——手动创建时写的显式来源优先于 PR base 推断)。
   * 必须走本方法改内存权威对象再由调用方 save() —— mongo-split 下 getBranch
   * 可能返回副本,直接改返回值不落盘(见 dispatcher 既往教训)。
   * @returns 是否发生写入
   */
  setBranchDerivedFrom(branchId: string, source: { branchId: string; branchName: string }): boolean {
    const branch = this.state.branches[branchId];
    if (!branch) return false;
    if (branch.derivedFromBranchId) return false;
    branch.derivedFromBranchId = source.branchId;
    branch.derivedFromBranchName = source.branchName;
    branch.derivedAt = new Date().toISOString();
    return true;
  }

  // ── Remote hosts (shared-service deployment targets, 2026-05-06) ──
  //
  // 系统级登记表。SSH 凭据已 seal（infra/secret-seal.ts），明文不出库。
  // 详见 doc/plan.cds-shared-service-extension.md 与 types.ts::RemoteHost。

  /** 列出所有远程主机（含 disabled）。 */
  getRemoteHosts(): RemoteHost[] {
    if (!this.state.remoteHosts) return [];
    return Object.values(this.state.remoteHosts);
  }

  getRemoteHost(id: string): RemoteHost | undefined {
    return this.state.remoteHosts?.[id];
  }

  addRemoteHost(host: RemoteHost): void {
    if (!this.state.remoteHosts) this.state.remoteHosts = {};
    if (this.state.remoteHosts[host.id]) {
      throw new Error(`RemoteHost id '${host.id}' already exists`);
    }
    if (Object.values(this.state.remoteHosts).some(h => h.name === host.name)) {
      throw new Error(`RemoteHost name '${host.name}' already exists`);
    }
    this.state.remoteHosts[host.id] = host;
    this.save();
  }

  /**
   * 更新主机字段。fields 不会触碰未传入的属性。
   * 改 SSH 凭据时调用方需自行 seal 后再传入。
   */
  updateRemoteHost(id: string, fields: Partial<RemoteHost>): RemoteHost {
    if (!this.state.remoteHosts || !this.state.remoteHosts[id]) {
      throw new Error(`RemoteHost not found: ${id}`);
    }
    const merged = { ...this.state.remoteHosts[id], ...fields, id };
    this.state.remoteHosts[id] = merged;
    this.save();
    return merged;
  }

  removeRemoteHost(id: string): boolean {
    if (!this.state.remoteHosts || !this.state.remoteHosts[id]) return false;
    delete this.state.remoteHosts[id];
    this.save();
    return true;
  }

  // ── shared-service deployments (append-only history, 2026-05-06) ──

  getServiceDeployments(): ServiceDeployment[] {
    if (!this.state.serviceDeployments) return [];
    return Object.values(this.state.serviceDeployments);
  }

  getServiceDeployment(id: string): ServiceDeployment | undefined {
    return this.state.serviceDeployments?.[id];
  }

  /** 取某个 project 最近的 deployment（按 startedAt 倒序，多 host 时返回每 host 最新一条）。 */
  getLatestDeploymentsByProject(projectId: string): ServiceDeployment[] {
    const all = this.getServiceDeployments().filter(d => d.projectId === projectId);
    const byHost = new Map<string, ServiceDeployment>();
    for (const d of all) {
      const prev = byHost.get(d.hostId);
      if (!prev || d.startedAt > prev.startedAt) byHost.set(d.hostId, d);
    }
    return Array.from(byHost.values());
  }

  addServiceDeployment(deployment: ServiceDeployment): void {
    if (!this.state.serviceDeployments) this.state.serviceDeployments = {};
    this.state.serviceDeployments[deployment.id] = deployment;
    this.save(HINT_RUNTIME);
  }

  /**
   * 追加一条阶段日志并 bump seq。SSE 流式推送时调用。
   * 不写盘的批量场景请用 patchServiceDeployment。
   */
  appendServiceDeploymentLog(
    id: string,
    entry: Omit<ServiceDeploymentLogEntry, 'at'> & { at?: string },
  ): ServiceDeployment {
    if (!this.state.serviceDeployments) this.state.serviceDeployments = {};
    const dep = this.state.serviceDeployments[id];
    if (!dep) throw new Error(`ServiceDeployment not found: ${id}`);
    dep.logs.push({
      at: entry.at || new Date().toISOString(),
      level: entry.level,
      message: entry.message,
      phase: entry.phase,
    });
    dep.seq = (dep.seq || 0) + 1;
    this.save(HINT_RUNTIME);
    return dep;
  }

  patchServiceDeployment(id: string, fields: Partial<ServiceDeployment>): ServiceDeployment {
    if (!this.state.serviceDeployments) this.state.serviceDeployments = {};
    const dep = this.state.serviceDeployments[id];
    if (!dep) throw new Error(`ServiceDeployment not found: ${id}`);
    const merged = { ...dep, ...fields, id, logs: dep.logs };
    this.state.serviceDeployments[id] = merged;
    this.save(HINT_RUNTIME);
    return merged;
  }

  // ── Release targets / plans / runs (preview → production control plane) ──

  getReleaseTargets(projectId?: string, options: { includeArchived?: boolean } = {}): ReleaseTarget[] {
    if (!this.state.releaseTargets) return [];
    return Object.values(this.state.releaseTargets)
      .filter((target) => !projectId || target.projectId === projectId)
      .filter((target) => options.includeArchived || target.lifecycle !== 'archived');
  }

  getReleaseTarget(id: string): ReleaseTarget | undefined {
    return this.state.releaseTargets?.[id];
  }

  upsertReleaseTarget(target: ReleaseTarget): ReleaseTarget {
    if (!this.state.releaseTargets) this.state.releaseTargets = {};
    const now = new Date().toISOString();
    const existing = this.state.releaseTargets[target.id];
    // 跨项目 id 复用防护：客户端可指定 id，若命中的既有目标属于其他项目，
    // 直接抛冲突（路由侧捕获返回 409），禁止盲合并覆盖他人项目的发布目标。
    if (existing && existing.projectId !== target.projectId) {
      throw new Error(`发布目标 '${target.id}' 已属于其他项目，无法跨项目覆盖`);
    }
    if (target.lifecycle !== 'archived' && target.isEnabled && target.isCanonical) {
      const environment = target.environment || 'production';
      const conflict = Object.values(this.state.releaseTargets).find((candidate) => (
        candidate.id !== target.id
        && candidate.projectId === target.projectId
        && candidate.lifecycle !== 'archived'
        && candidate.isEnabled
        && candidate.isCanonical
        && (candidate.environment || 'production') === environment
      ));
      if (conflict) {
        throw new Error(`项目 ${target.projectId} 的 ${environment} 环境已有主发布目标: ${conflict.name}`);
      }
    }
    this.state.releaseTargets[target.id] = {
      ...existing,
      ...target,
      ...(existing?.governance?.required ? { governance: existing.governance } : {}),
      createdAt: existing?.createdAt || target.createdAt || now,
      updatedAt: now,
    };
    this.save();
    return this.state.releaseTargets[target.id];
  }

  removeReleaseTarget(id: string): boolean {
    if (!this.state.releaseTargets?.[id]) return false;
    delete this.state.releaseTargets[id];
    this.save();
    return true;
  }

  // ── 监控中心：自定义探测目标 ──

  listUptimeMonitors(projectId?: string): UptimeCustomMonitor[] {
    if (!this.state.uptimeMonitors) return [];
    return Object.values(this.state.uptimeMonitors)
      .filter((monitor) => !projectId || monitor.projectId === projectId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * 记一次功能监控的观测证据，新的在前，只留最近 MAX_OBSERVATIONS 条。
   *
   * 为什么截断：监控看的是趋势，不是审计日志。不截断的话每 6 小时一条、
   * 一年下来单条监控上千条证据，state 台账会被撑爆，而没人会翻半年前那次生成。
   */
  recordMonitorObservation(monitorId: string, observation: MonitorObservation): void {
    const monitor = this.state.uptimeMonitors?.[monitorId];
    if (!monitor) return;
    const kept = [observation, ...(monitor.observations || [])].slice(0, MAX_OBSERVATIONS);
    monitor.observations = kept;
    monitor.updatedAt = new Date().toISOString();
    this.save(HINT_RUNTIME);
  }

  getMonitorSubscriptions(): NonNullable<CdsState['monitorSubscriptions']> {
    let changed = false;
    const subscriptions = this.state.monitorSubscriptions ??= {};
    for (const monitor of this.listUptimeMonitors()) {
      const id = customProbeTargetId(monitor);
      if (!subscriptions[id]) { subscriptions[id] = { subscribed: monitor.enabled !== false, updatedBy: 'registered-monitor', updatedAt: monitor.createdAt }; changed = true; }
    }
    if (changed) this.save(HINT_GLOBAL);
    return structuredClone(subscriptions);
  }

  setMonitorSubscription(targetId: string, subscribed: boolean, updatedBy: string): void {
    (this.state.monitorSubscriptions ??= {})[targetId] = { subscribed, updatedBy, updatedAt: new Date().toISOString() };
    this.save(HINT_GLOBAL);
  }

  getMonitorNotifications(): import('./alarm-route.js').MonitorNotificationSettings {
    return structuredClone(this.state.monitorNotifications ?? {});
  }

  setMonitorNotifications(settings: import('./alarm-route.js').MonitorNotificationSettings): void {
    this.state.monitorNotifications = structuredClone(settings);
    this.save(HINT_RUNTIME);
  }

  async recordMcpMonitorAudit(evidence: import('./mcp-monitor.js').McpCallEvidence): Promise<void> {
    this.state.mcpMonitorAudits = [evidence, ...(this.state.mcpMonitorAudits ?? [])].slice(0, 200);
    this.save(HINT_GLOBAL);
    await this.flush();
  }

  setIndexPlanSummary(summary: import('../types.js').IndexPlanSummary): void {
    this.state.indexPlanSummaries = { ...(this.state.indexPlanSummaries ?? {}), [summary.branchId]: structuredClone(summary) };
    this.save(HINT_GLOBAL);
  }

  listIndexPlanSummaries(projectId: string): import('../types.js').IndexPlanSummary[] {
    return Object.values(this.state.indexPlanSummaries ?? {})
      .filter((s) => s.projectId === projectId && !!this.getBranch(s.branchId))
      .map((s) => structuredClone(s));
  }

  /** 按 id 覆盖写入（开始时写一次、结束时再写一次），新的在前，最多 200 条。 */
  async recordIndexApplyAudit(job: import('./mongo-index-catalog.js').IndexApplyJob): Promise<void> {
    const rest = (this.state.indexApplyAudits ?? []).filter((j) => j.id !== job.id);
    this.state.indexApplyAudits = [structuredClone(job), ...rest].slice(0, 200);
    this.save(HINT_GLOBAL);
    await this.flush();
  }

  listIndexApplyAudits(branchId?: string): import('./mongo-index-catalog.js').IndexApplyJob[] {
    return structuredClone((this.state.indexApplyAudits ?? []).filter((j) => !branchId || j.branchId === branchId));
  }

  listMcpMonitorAudits(): import('./mcp-monitor.js').McpCallEvidence[] {
    return structuredClone(this.state.mcpMonitorAudits ?? []);
  }

  getUptimeMonitor(id: string): UptimeCustomMonitor | undefined {
    return this.state.uptimeMonitors?.[id];
  }

  upsertUptimeMonitor(monitor: UptimeCustomMonitor): UptimeCustomMonitor {
    if (!this.state.uptimeMonitors) this.state.uptimeMonitors = {};
    const existing = this.state.uptimeMonitors[monitor.id];
    // 归属项目允许改：编辑弹窗把「归属项目」摆成了可编辑字段，管理员把一条监控
    // 从系统级挪到项目、或在项目间挪，都是正当操作（Codex PR #1514 第二轮 P2）。
    // 「客户端指定 id 命中他人条目」的防护在路由层：写入只给管理员身份，且新增时
    // id 已存在直接 409，不在这里再判一遍项目。
    const now = new Date().toISOString();
    const saved: UptimeCustomMonitor = {
      ...existing,
      ...monitor,
      createdAt: existing?.createdAt || monitor.createdAt || now,
      updatedAt: now,
    };
    // 新接入不能继承旧版本删除后残留的静默；正常编辑保留现有通知。
    if (!existing) this.clearUptimeMonitorNotifications(monitor.id);
    this.state.uptimeMonitors[monitor.id] = saved;
    if (!existing) (this.state.monitorSubscriptions ??= {})[customProbeTargetId(saved)] ??= {
      subscribed: saved.enabled !== false, updatedAt: now, updatedBy: saved.createdBy || 'registered-monitor',
    };
    this.save(HINT_RUNTIME);
    return saved;
  }

  removeUptimeMonitor(id: string): boolean {
    if (!this.deleteUptimeMonitorState(id)) return false;
    this.save(HINT_RUNTIME);
    return true;
  }

  private clearUptimeMonitorNotifications(id: string): void {
    const targetId = customProbeTargetId({ id });
    const settings = this.state.monitorNotifications;
    for (const entries of [settings?.overrides, settings?.mutedUntil, settings?.acknowledgedAt]) {
      if (entries) delete entries[targetId];
    }
  }

  /** 由单项、分支、项目删除共用；各调用者仍只提交自己的原子保存。 */
  private deleteUptimeMonitorState(id: string): boolean {
    if (!this.state.uptimeMonitors?.[id]) return false;
    delete this.state.uptimeMonitors[id];
    this.clearUptimeMonitorNotifications(id);
    // Keep explicit opt-outs across discovery disappearance/reappearance of the stable id.
    if (this.state.monitorSubscriptions?.[customProbeTargetId({ id })]?.subscribed) delete this.state.monitorSubscriptions[customProbeTargetId({ id })];
    return true;
  }

  getReleasePlans(projectId?: string): ReleasePlan[] {
    if (!this.state.releasePlans) return [];
    return Object.values(this.state.releasePlans)
      .filter((plan) => !projectId || plan.projectId === projectId);
  }

  getReleasePlan(id: string): ReleasePlan | undefined {
    return this.state.releasePlans?.[id];
  }

  upsertReleasePlan(plan: ReleasePlan): ReleasePlan {
    if (!this.state.releasePlans) this.state.releasePlans = {};
    this.state.releasePlans[plan.id] = plan;
    this.save();
    return plan;
  }

  getReleaseBatches(projectId?: string): import('../domain/release-batch.js').ReleaseBatch[] {
    return Object.values(this.state.releaseBatches || {})
      .filter(batch => !projectId || batch.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(batch => structuredClone(batch));
  }

  getReleaseBatch(id: string): import('../domain/release-batch.js').ReleaseBatch | undefined {
    const batch = this.state.releaseBatches && Object.hasOwn(this.state.releaseBatches, id) ? this.state.releaseBatches[id] : undefined;
    return batch ? structuredClone(batch) : undefined;
  }

  saveReleaseBatch(batch: import('../domain/release-batch.js').ReleaseBatch): void {
    this.state.releaseBatches ||= {};
    this.state.releaseBatches[batch.id] = structuredClone(batch);
    this.save(HINT_RUNTIME);
  }

  /** 发布单存在自己的集合里，这里只接一个读口，给分支保护判断用。 */
  private releaseOrderSource?: (projectId?: string) => ReleaseOrder[];
  attachReleaseOrders(source: (projectId?: string) => ReleaseOrder[]): void { this.releaseOrderSource = source; }
  getReleaseOrders(projectId?: string): ReleaseOrder[] { return this.releaseOrderSource?.(projectId) ?? []; }

  getReleaseGovernance(): import('../domain/release-governance.js').ReleaseGovernanceState {
    return structuredClone(this.state.releaseGovernance || { authorizations: {}, attempts: [], mergeBacks: {} });
  }

  saveReleaseGovernance(value: import('../domain/release-governance.js').ReleaseGovernanceState): void {
    this.state.releaseGovernance = structuredClone(value);
    this.save(HINT_GLOBAL);
  }

  getReleaseRuns(filter: { projectId?: string; targetId?: string; branchId?: string } = {}): ReleaseRun[] {
    if (!this.state.releaseRuns) return [];
    return Object.values(this.state.releaseRuns)
      .filter((run) => !filter.projectId || run.projectId === filter.projectId)
      .filter((run) => !filter.targetId || run.targetId === filter.targetId)
      .filter((run) => !filter.branchId || run.branchId === filter.branchId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getReleaseRun(id: string): ReleaseRun | undefined {
    return this.state.releaseRuns?.[id];
  }

  addReleaseRun(run: ReleaseRun): ReleaseRun {
    if (!this.state.releaseRuns) this.state.releaseRuns = {};
    if (this.state.releaseRuns[run.releaseId]) {
      throw new Error(`ReleaseRun already exists: ${run.releaseId}`);
    }
    const context = getAgentOperationContext();
    const enriched: ReleaseRun = {
      ...run,
      requestId: run.requestId ?? context?.requestId,
      operationId: run.operationId ?? context?.operationId,
      agentIdentity: run.agentIdentity ?? context?.identity,
    };
    this.state.releaseRuns[run.releaseId] = enriched;
    this.pruneReleaseRuns(enriched.targetId);
    this.save(HINT_RUNTIME);
    return enriched;
  }

  patchReleaseRun(id: string, fields: Partial<ReleaseRun>): ReleaseRun {
    if (!this.state.releaseRuns?.[id]) {
      throw new Error(`ReleaseRun not found: ${id}`);
    }
    const current = this.state.releaseRuns[id];
    // logs 与 firstEventSeq 必须成对锁死在 current 上：patch 从不改日志，
    // 却能被传进一个 firstEventSeq: undefined 把截断标记冲掉，客户端从此收不到「已截断」。
    const merged = {
      ...current,
      ...fields,
      releaseId: id,
      logs: current.logs,
      firstEventSeq: current.firstEventSeq,
    };
    this.state.releaseRuns[id] = merged;
    this.save(HINT_RUNTIME);
    return merged;
  }

  /**
   * 追加一条发布日志。**内存永远同步更新，落盘攒批。**
   *
   * 事故值：这里曾经每行一次 save()。SSH 输出按 chunk 逐行 emit，一次发布上千行，
   * 而 releaseRuns 属 global rest —— 每次 flush 都要把全部 run 的全部日志整份序列化 /
   * structuredClone，于是单次发布的持久化开销是平方级（1200 行 = 1200 次全量快照）。
   *
   * SSE 与 afterSeq 回放读的都是内存里的 run.logs，攒批不影响实时性；
   * 尾巴由状态迁移兜底：patchStatus / patchReleaseRun 每次都整份 save，
   * 终态、步骤推进、心跳都会把攒下的行一并落盘。
   */
  appendReleaseRunLog(
    id: string,
    entry: Omit<ReleaseLogEntry, 'seq' | 'at'> & { at?: string },
  ): ReleaseRun {
    if (!this.state.releaseRuns?.[id]) {
      throw new Error(`ReleaseRun not found: ${id}`);
    }
    const run = this.state.releaseRuns[id];
    appendBoundedReleaseLog(run, entry);
    this.pendingReleaseLogLines += 1;
    // 时钟以日志自身时间戳为准：调用方给了 at 就用它，测试据此可以在不真等一秒的
    // 前提下断言落盘节奏，生产路径不给 at 则退回真实时钟。
    const parsedAt = entry.at ? Date.parse(entry.at) : Number.NaN;
    const nowMs = Number.isFinite(parsedAt) ? parsedAt : Date.now();
    if (shouldPersistReleaseLog({
      pendingLines: this.pendingReleaseLogLines,
      lastSaveAtMs: this.lastReleaseLogSaveAtMs,
      nowMs,
      level: entry.level,
    })) {
      this.lastReleaseLogSaveAtMs = nowMs;
      // hint 让 mongo-split 免于克隆 branches/deploymentRuns 等大 kind。
      this.save(HINT_RUNTIME);
    } else {
      this.scheduleReleaseLogFlush();
    }
    return run;
  }

  /**
   * 攒够时间就自己落盘，不等下一行日志来触发。
   * 已经排上队就不重排：目的是「第一行 pending 之后最多 N 毫秒必落盘」，
   * 每来一行就重置会让持续输出的日志永远推迟落盘（debounce 的反效果）。
   */
  private scheduleReleaseLogFlush(): void {
    if (this.releaseLogFlushTimer) return;
    this.releaseLogFlushTimer = setTimeout(() => {
      this.releaseLogFlushTimer = null;
      try { this.flushPendingReleaseLogs(); } catch { /* 落盘失败不该炸掉定时器回调 */ }
    }, RELEASE_LOG_FLUSH_INTERVAL_MS);
    this.releaseLogFlushTimer.unref?.();
  }

  /** 强制把攒批中的发布日志落盘。发布执行体收尾时调用，保证不丢尾巴。 */
  flushPendingReleaseLogs(): void {
    if (this.releaseLogFlushTimer) {
      clearTimeout(this.releaseLogFlushTimer);
      this.releaseLogFlushTimer = null;
    }
    if (this.pendingReleaseLogLines <= 0) return;
    this.lastReleaseLogSaveAtMs = Date.now();
    this.save(HINT_RUNTIME);
  }

  /**
   * 发布 run 保留策略。淘汰判据（含「谁绝不能删」）在 release-retention.ts，
   * 这里只负责删除与记账 —— 保留策略是破坏性动作，必须留下一条谁在什么时候删了多少的痕迹，
   * 否则用户回头找不到历史发布记录时没人说得清是被谁清掉的。
   */
  private pruneReleaseRuns(targetId: string): void {
    if (!targetId || !this.state.releaseRuns) return;
    const runs = Object.values(this.state.releaseRuns).filter((run) => run.targetId === targetId);
    const doomed = selectReleaseRunsToPrune({ runs, nowMs: Date.now() });
    if (doomed.length === 0) return;
    const batchReferences = new Set(this.getReleaseBatches().flatMap(batch => batch.targets.flatMap(row =>
      [row.previousReleaseId, row.runId, row.rollbackRunId, ...row.attempts.map(attempt => attempt.runId)])));
    const pruned = doomed.filter(releaseId => !batchReferences.has(releaseId));
    for (const releaseId of pruned) delete this.state.releaseRuns[releaseId];
    if (pruned.length) console.warn(`[release] 保留策略淘汰目标 ${targetId} 的 ${pruned.length} 条历史发布记录: ${pruned.join(', ')}`);
  }

  // ── 发布前检查结论（阶段三记账）──
  //
  // 结论落库是为了让「向导里看到的那份」与「真正放行发布的那份」是同一份，
  // 而不是两次独立的 SSH + HTTP 探测。复用判据见 release-retention.ts。

  getReleasePreflight(id: string): ReleasePreflightRecord | undefined {
    return this.state.releasePreflights?.[id];
  }

  /** 按目标列出预检记录，最新在前。存量状态没有 releasePreflights 键，一律 `?.` 兜底。 */
  getReleasePreflights(filter: { targetId?: string; branchId?: string } = {}): ReleasePreflightRecord[] {
    if (!this.state.releasePreflights) return [];
    return Object.values(this.state.releasePreflights)
      .filter((record) => !filter.targetId || record.targetId === filter.targetId)
      .filter((record) => !filter.branchId || record.branchId === filter.branchId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  addReleasePreflight(record: ReleasePreflightRecord): ReleasePreflightRecord {
    if (!this.state.releasePreflights) this.state.releasePreflights = {};
    this.state.releasePreflights[record.id] = record;
    this.pruneReleasePreflights(record.targetId);
    this.save(HINT_RUNTIME);
    return record;
  }

  private pruneReleasePreflights(targetId: string): void {
    if (!targetId || !this.state.releasePreflights) return;
    const records = Object.values(this.state.releasePreflights).filter((item) => item.targetId === targetId);
    // 仍被保留 run 引用的结论不许删，否则 run 上那条审计链接指向空气。
    // 引用集从当前 releaseRuns 现算：run 保留策略先跑、preflight 裁剪后跑，
    // 被淘汰的 run 自然不在这里，不会把它的结论永久钉住。
    const referencedIds = Object.values(this.state.releaseRuns || {})
      .filter((run) => run.targetId === targetId && run.preflightId)
      .map((run) => run.preflightId as string);
    for (const id of selectReleasePreflightsToPrune({ records, nowMs: Date.now(), referencedIds })) {
      delete this.state.releasePreflights[id];
    }
  }

  getLatestSuccessfulReleaseRun(targetId: string, beforeReleaseId?: string): ReleaseRun | undefined {
    const runs = this.getReleaseRuns({ targetId })
      // 「哪些 run 算成功版本」与保留策略的保护集必须是同一个判据：
      // 这里放宽一点、那边收紧一点，就会出现「下拉里有、点下去说没有」。
      .filter(isSuccessfulReleaseRun);
    if (!beforeReleaseId) return runs[0];
    const current = this.getReleaseRun(beforeReleaseId);
    const beforeTs = current?.startedAt;
    return runs.find((run) => run.releaseId !== beforeReleaseId && (!beforeTs || run.startedAt < beforeTs));
  }

  // ── CDS configuration pairing connections (MAP / CLI partners, 2026-05-06) ──
  //
  // 配对连接登记。pairing token / long token 仅存 SHA256 hash，明文不出库。
  // 详见 doc/spec.cds.map-pairing-protocol.md 与 types.ts::CdsConnection。

  /** 列出全部连接（含 pending-pairing / revoked）。 */
  getCdsConnections(): CdsConnection[] {
    if (!this.state.cdsConnections) return [];
    return Object.values(this.state.cdsConnections);
  }

  /** 仅返回 status='active' 的连接，供长效 token 鉴权 / partner API 列表。 */
  getActiveCdsConnections(): CdsConnection[] {
    return this.getCdsConnections().filter(c => c.status === 'active');
  }

  getCdsConnection(id: string): CdsConnection | undefined {
    return this.state.cdsConnections?.[id];
  }

  /** 按 pairingTokenHash 查找；找不到（或已过期 / 已用）返回 undefined。 */
  findCdsConnectionByPairingHash(hash: string): CdsConnection | undefined {
    if (!this.state.cdsConnections) return undefined;
    return Object.values(this.state.cdsConnections).find(
      c => c.status === 'pending-pairing' && c.pairingTokenHash === hash,
    );
  }

  /** 按 longTokenHash 查找 active connection；用于鉴权。 */
  findActiveCdsConnectionByLongTokenHash(hash: string): CdsConnection | undefined {
    if (!this.state.cdsConnections) return undefined;
    return Object.values(this.state.cdsConnections).find(
      c => c.status === 'active' && c.longTokenHash === hash,
    );
  }

  addCdsConnection(connection: CdsConnection): void {
    if (!this.state.cdsConnections) this.state.cdsConnections = {};
    if (this.state.cdsConnections[connection.id]) {
      throw new Error(`CdsConnection id '${connection.id}' already exists`);
    }
    this.state.cdsConnections[connection.id] = connection;
    this.save(HINT_GLOBAL);
  }

  /**
   * 更新连接字段。改 pairing/long token hash 时调用方需先自己计算 hash 再传入。
   */
  updateCdsConnection(id: string, fields: Partial<CdsConnection>): CdsConnection {
    if (!this.state.cdsConnections || !this.state.cdsConnections[id]) {
      throw new Error(`CdsConnection not found: ${id}`);
    }
    const merged = { ...this.state.cdsConnections[id], ...fields, id };
    this.state.cdsConnections[id] = merged;
    this.save(HINT_GLOBAL);
    return merged;
  }

  activateCdsConnection(id: string, fields: Partial<CdsConnection>, previousId?: string): CdsConnection {
    const connections = this.state.cdsConnections;
    const pending = connections?.[id];
    if (!connections || pending?.status !== 'pending-pairing') {
      throw new Error('CDS connection is no longer pending');
    }
    const active: CdsConnection = { ...pending, ...fields, id, status: 'active' };
    const previous = previousId ? connections[previousId] : undefined;
    if (previous?.status === 'active' && previous.id !== id) {
      connections[previous.id] = { ...previous, status: 'revoked', longTokenHash: undefined };
    }
    connections[id] = active;
    this.save(HINT_GLOBAL);
    return active;
  }

  removeCdsConnection(id: string): boolean {
    if (!this.state.cdsConnections || !this.state.cdsConnections[id]) return false;
    delete this.state.cdsConnections[id];
    this.save(HINT_GLOBAL);
    return true;
  }

  /**
   * GC 过期的 pending-pairing 连接。HostedService 周期调，避免堆积。
   * 返回被删除的 id 列表（审计用）。
   */
  gcExpiredPairingConnections(): string[] {
    if (!this.state.cdsConnections) return [];
    // 用数值 epoch 比较，避免 ISO 字串 lexicographic 比较被非 'Z' 时区后缀
    // （例如 +00:00）骗到（PR #529 Bugbot LOW）。`Date.parse` 返回 NaN 时
    // 这条记录视作"格式坏"直接清掉，不阻塞 GC。
    const nowMs = Date.now();
    const removed: string[] = [];
    for (const [id, conn] of Object.entries(this.state.cdsConnections)) {
      if (conn.status !== 'pending-pairing') continue;
      if (!conn.pairingExpiresAt) continue;
      const expMs = Date.parse(conn.pairingExpiresAt);
      if (Number.isFinite(expMs) && expMs > nowMs) continue;
      delete this.state.cdsConnections[id];
      removed.push(id);
    }
    if (removed.length > 0) this.save(HINT_GLOBAL);
    return removed;
  }

  // ── CDS system integrations ──

  /**
   * 读取 CDS 系统级 MAP 缺陷转发配置。Token 只在服务端内存中解密，调用方不得
   * 直接返回给前端。旧状态没有本字段时返回 undefined。
   */
  getBugReportForwardingConfig(): (Omit<BugReportForwardingSettings, 'tokenEncrypted'> & { token: string }) | undefined {
    const stored = this.state.bugReportForwarding;
    if (!stored) return undefined;
    const token = unsealToken(stored.tokenEncrypted).trim();
    if (!stored.baseUrl?.trim() || !token) return undefined;
    return {
      baseUrl: stored.baseUrl.trim().replace(/\/+$/, ''),
      token,
      assigneeUserId: stored.assigneeUserId?.trim() || undefined,
      updatedAt: stored.updatedAt,
    };
  }

  /** 保存 CDS 系统级 MAP 缺陷转发配置；密钥不进入 customEnv。 */
  setBugReportForwardingConfig(input: {
    baseUrl: string;
    token: string;
    assigneeUserId?: string;
  }): BugReportForwardingSettings {
    const settings: BugReportForwardingSettings = {
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
      tokenEncrypted: sealToken(input.token.trim()),
      assigneeUserId: input.assigneeUserId?.trim() || undefined,
      updatedAt: new Date().toISOString(),
    };
    this.state.bugReportForwarding = settings;
    this.save(HINT_GLOBAL);
    return settings;
  }

  clearBugReportForwardingConfig(): boolean {
    if (!this.state.bugReportForwarding) return false;
    delete this.state.bugReportForwarding;
    this.save(HINT_GLOBAL);
    return true;
  }

  // ── 身份层：主体 / 用户级凭证 / 项目授权（2026-09-01）──
  //
  // 三张表都是**纯增量**：缺省为空数组，任何存量安装的行为不变。它们回答的是
  // 此前系统答不上来的一个问题——「这把钥匙是谁的」。没有它，钥匙就是身份，
  // 于是丢钥匙等于丢身份、换钥匙等于作废已批的授权、吊销列表看不出归属。

  getPrincipals(): Principal[] {
    return this.state.principals || [];
  }

  getHumanAccessRecoveries(): NonNullable<CdsState['humanAccessRecovery']> {
    return this.state.humanAccessRecovery || {};
  }

  /** Journal changes travel in the same snapshot as the next access mutation. */
  setHumanAccessRecovery(id: string, record: NonNullable<CdsState['humanAccessRecovery']>[string] | undefined): void {
    if (!this.state.humanAccessRecovery) this.state.humanAccessRecovery = {};
    if (record) this.state.humanAccessRecovery[id] = record;
    else delete this.state.humanAccessRecovery[id];
  }

  getPrincipal(id: string): Principal | undefined {
    return (this.state.principals || []).find((p) => p.id === id);
  }

  addPrincipal(entry: Principal): void {
    if (!this.state.principals) this.state.principals = [];
    this.state.principals.push(entry);
    this.save(HINT_GLOBAL);
  }

  /** 停用一个主体：它名下所有凭证立刻不可用，但记录保留（审计）。 */
  setPrincipalStatus(id: string, status: Principal['status'], actor?: string): boolean {
    const entry = (this.state.principals || []).find((p) => p.id === id);
    if (!entry) return false;
    entry.status = status;
    if (status === 'disabled') {
      entry.disabledAt = new Date().toISOString();
      if (actor) entry.disabledBy = actor;
    } else {
      delete entry.disabledAt;
      delete entry.disabledBy;
    }
    this.save(HINT_GLOBAL);
    return true;
  }

  touchPrincipalSeen(id: string): void {
    const entry = (this.state.principals || []).find((p) => p.id === id);
    if (!entry) return;
    entry.lastSeenAt = new Date().toISOString();
    try { this.save(HINT_ACCESS_TIMES); } catch { /* best-effort */ }
  }

  getUserCredentials(): UserCredential[] {
    return this.state.userCredentials || [];
  }

  addUserCredential(entry: UserCredential): void {
    if (!this.state.userCredentials) this.state.userCredentials = [];
    this.state.userCredentials.push(entry);
    this.save(HINT_GLOBAL);
  }

  /**
   * 解析明文 `cdsu_<suffix>` 找到未吊销的用户级凭证。
   *
   * 与项目级同一套做法：只存 sha256、定长比较。**过期判定不在这里做** ——
   * 这里只回答「是哪一张」，能不能用由 identity.credentialUsability 统一判，
   * 免得两处各写一份过期逻辑然后漂移。
   */
  findUserCredentialByPlaintext(plaintextKey: string): UserCredential | undefined {
    if (!plaintextKey || !plaintextKey.startsWith('cdsu_')) return undefined;
    const hash = crypto.createHash('sha256').update(plaintextKey).digest('hex');
    const hashBuf = Buffer.from(hash, 'hex');
    for (const entry of this.state.userCredentials || []) {
      if (entry.revokedAt) continue;
      try {
        const entryBuf = Buffer.from(entry.hash, 'hex');
        if (entryBuf.length !== hashBuf.length) continue;
        if (crypto.timingSafeEqual(entryBuf, hashBuf)) return entry;
      } catch { /* malformed hash in state, skip */ }
    }
    return undefined;
  }

  /** 记一次使用；`newExpiresAt` 有值时同时滑动续期（用一次自动续）。 */
  touchUserCredential(id: string, newExpiresAt?: string): void {
    const entry = (this.state.userCredentials || []).find((c) => c.id === id);
    if (!entry) return;
    entry.lastUsedAt = new Date().toISOString();
    if (newExpiresAt) entry.expiresAt = newExpiresAt;
    try { this.save(HINT_ACCESS_TIMES); } catch { /* best-effort */ }
  }

  /** 记一次签发（签发留痕：留痕是这套设计唯一的安全收益，看不见就等于没留）。 */
  recordUserCredentialIssue(id: string): void {
    const entry = (this.state.userCredentials || []).find((c) => c.id === id);
    if (!entry) return;
    entry.issuedCount = (entry.issuedCount || 0) + 1;
    entry.lastIssuedAt = new Date().toISOString();
    try { this.save(HINT_GLOBAL); } catch { /* best-effort */ }
  }

  revokeUserCredential(id: string, actor?: string): boolean {
    const entry = (this.state.userCredentials || []).find((c) => c.id === id);
    if (!entry) return false;
    if (!entry.revokedAt) {
      entry.revokedAt = new Date().toISOString();
      if (actor) entry.revokedBy = actor;
      this.save(HINT_GLOBAL);
    }
    return true;
  }

  getProjectGrants(): ProjectGrant[] {
    return this.state.projectGrants || [];
  }

  addProjectGrant(entry: ProjectGrant): void {
    if (!this.state.projectGrants) this.state.projectGrants = [];
    // 同一 (主体, 项目) 已有未撤销授权时不重复写 —— 授权是集合语义，不是流水。
    const existing = this.state.projectGrants.find(
      (g) => g.principalId === entry.principalId && g.projectId === entry.projectId && !g.revokedAt,
    );
    if (existing) return;
    this.state.projectGrants.push(entry);
    this.save(HINT_GLOBAL);
  }

  revokeProjectGrant(id: string, actor?: string): boolean {
    const entry = (this.state.projectGrants || []).find((g) => g.id === id);
    if (!entry) return false;
    if (!entry.revokedAt) {
      entry.revokedAt = new Date().toISOString();
      if (actor) entry.revokedBy = actor;
      this.save(HINT_GLOBAL);
    }
    return true;
  }

  /** 全部项目级凭证（带上所属项目），供权限总览按主体聚合。 */
  getAllAgentKeysWithProject(): Array<AgentKey & { projectId: string; projectName: string }> {
    const out: Array<AgentKey & { projectId: string; projectName: string }> = [];
    for (const project of this.state.projects || []) {
      for (const key of project.agentKeys || []) {
        out.push({ ...key, projectId: project.id, projectName: project.aliasName || project.name });
      }
    }
    return out;
  }

  // ── Project-scoped Agent Keys ──
  //
  // Each AgentKey stores only the sha256 of the plaintext key; the key
  // prefix (`cdsp_<slugHead12>_...`) is a readable signing-time hint;
  // the saved hash binding identifies the owning project after a rename.
  // Plaintext is shown once at signing time and never persisted.

  /** Append an AgentKey entry under a project. Creates the array on demand. */
  addAgentKey(projectId: string, entry: AgentKey): void {
    if (!this.state.projects) return;
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) throw new Error(`Project '${projectId}' not found`);
    const project = this.state.projects[idx];
    if (!project.agentKeys) project.agentKeys = [];
    project.agentKeys.push(entry);
    project.updatedAt = new Date().toISOString();
    this.save([{ kind: 'projects', id: projectId }]);
  }

  /** List all AgentKey entries for a project (revoked entries included for audit). */
  getAgentKeys(projectId: string): AgentKey[] {
    const project = (this.state.projects || []).find((p) => p.id === projectId);
    return project?.agentKeys || [];
  }

  /**
   * Mark a key revoked. Keeps the entry so the audit trail (who signed,
   * when, last used) survives. Returns true on match, false otherwise.
   */
  revokeAgentKey(projectId: string, keyId: string): boolean {
    if (!this.state.projects) return false;
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project?.agentKeys) return false;
    const entry = project.agentKeys.find((k) => k.id === keyId);
    if (!entry) return false;
    if (!entry.revokedAt) {
      entry.revokedAt = new Date().toISOString();
      project.updatedAt = new Date().toISOString();
      this.save([{ kind: 'projects', id: projectId }]);
    }
    return true;
  }

  /**
   * 项目级 Key 此刻能不能通过鉴权，以及不能的原因。
   *
   * 这是唯一判据：findAgentKeyForAuth 用它放行，Key 管理列表用它显示状态。
   * 两处若各写一份，列表就会把鉴权早已拒绝的 Key 显示成「有效」——旧列表
   * 只看 revokedAt，过期和随主体停用的 Key 一直被报成「未吊销」。
   */
  agentKeyUsability(
    projectId: string,
    entry: AgentKey,
    now: number = Date.now(),
  ): { usable: true } | { usable: false; reason: 'revoked' | 'expired' | 'principal-disabled' | 'principal-missing' | 'grant-revoked' | 'grant-pending' } {
    if (entry.revokedAt) return { usable: false, reason: 'revoked' };
    // 身份层（2026-09-01）：新签发的项目级凭证是短命的（用即续）。存量密钥
    // 没有 expiresAt，这里恒为 false —— 与启用前逐字节一致，零回归。
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return { usable: false, reason: 'expired' };
    // 归属主体的凭据，撤销要**当场**生效：界面上写着「停用后它名下所有凭证
    // 立刻不可用」，撤销授权同理。只按密钥自己的 revokedAt 判，等于让这两条
    // 承诺落空最长 30 天。判据不在这里另写一份，直接借身份层那一份。
    //
    // 只对带 principalId 的密钥生效 —— 存量密钥没有主体、没有授权行，
    // 这段整个跳过，与启用前逐字节一致。
    if (entry.principalId) {
      // 绑定同主体的项目凭据也不能使用尚未确认落盘的临时授权。
      if (isHumanProjectGrantUpdatePending(this, entry.principalId)) return { usable: false, reason: 'grant-pending' };
      const principal = (this.state.principals || []).find((p) => p.id === entry.principalId);
      const principalCheck = credentialUsability(entry, principal, now, true);
      if (!principalCheck.usable) {
        return { usable: false, reason: principalCheck.reason === 'principal-missing' ? 'principal-missing' : principalCheck.reason === 'principal-disabled' ? 'principal-disabled' : principalCheck.reason === 'revoked' ? 'revoked' : 'expired' };
      }
      if (!hasProjectKeyGrant(this.state.projectGrants || [], entry, projectId)) return { usable: false, reason: 'grant-revoked' };
      // The user's device may have been disconnected before the child keys were persisted.
      if (entry.issuedByCredentialId) {
        const device = this.getUserCredentials().find(c => c.id === entry.issuedByCredentialId);
        if (!device && entry.issuedVia === 'device-recovery') return { usable: false, reason: 'revoked' };
        if (device?.memberScoped) {
          if (device.principalId !== entry.principalId || !device.projectIds?.includes(projectId)) {
            return { usable: false, reason: 'grant-revoked' };
          }
          const parent = credentialUsability(device, principal, now, true);
          if (!parent.usable) return parent;
        }
      }
    }
    return { usable: true };
  }

  /** 全局 Key 此刻能不能通过鉴权；与 findGlobalAgentKeyForAuth 同一判据。 */
  static globalAgentKeyUsability(
    entry: Pick<GlobalAgentKey, 'revokedAt' | 'expiresAt'>,
    now: number = Date.now(),
  ): { usable: true } | { usable: false; reason: 'revoked' | 'expired' } {
    if (entry.revokedAt) return { usable: false, reason: 'revoked' };
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return { usable: false, reason: 'expired' };
    return { usable: true };
  }

  /**
   * Parse an incoming plaintext key `cdsp_<slugHead12>_<suffix>` and find
   * the matching non-revoked AgentKey across all projects. Uses
   * timingSafeEqual for hash comparison so the endpoint doesn't leak
   * hash bytes via timing.
   *
   * Returns null on any failure (malformed prefix, no
   * matching hash, key revoked).
   */
  findAgentKeyForAuth(plaintextKey: string): ({ projectId: string; keyId: string; memberPrincipalId?: string } & ProjectAgentKeyPermissions) | null {
    if (!plaintextKey || !plaintextKey.startsWith('cdsp_')) return null;
    // Strict shape: cdsp_<slugHead>_<suffix>
    const parts = plaintextKey.split('_');
    if (parts.length < 3) return null;
    const slugHead = parts[1].toLowerCase();
    if (!slugHead) return null;
    const hash = crypto.createHash('sha256').update(plaintextKey).digest('hex');
    const hashBuf = Buffer.from(hash, 'hex');
    for (const project of this.state.projects || []) {
      // 哈希归属才是权限依据；slug 前缀只是签发时的可读提示，改名不会撤销凭据。
      for (const entry of project.agentKeys || []) {
        if (!this.agentKeyUsability(project.id, entry).usable) continue;
        try {
          const entryBuf = Buffer.from(entry.hash, 'hex');
          if (entryBuf.length !== hashBuf.length) continue;
          if (crypto.timingSafeEqual(entryBuf, hashBuf)) {
            const source = entry.issuedByCredentialId
              && this.getUserCredentials().find(credential => credential.id === entry.issuedByCredentialId);
            return { projectId: project.id, keyId: entry.id,
              ...(source && source.memberScoped ? { memberPrincipalId: source.principalId } : {}),
              ...(entry.projectAccess ? { projectAccess: entry.projectAccess } : {}),
              ...(entry.planningAccess ? { planningAccess: entry.planningAccess } : {}),
              ...(entry.designAccess ? { designAccess: entry.designAccess } : {}) };
          }
        } catch {
          /* malformed hash in state, skip */
        }
      }
    }
    return null;
  }

  // Display only. A new read can recreate this after a restart. No repository
  // address, credential, or growing history in the persisted project document.
  private readonly setupReads = new ExpiringReadCache<{ at: string; environment: 'local' | 'cloud' }>(
    24 * 60 * 60 * 1000, 4096,
  );

  projectSetupRead(projectId: string, key: AgentKey) {
    const read = this.setupReads.get(JSON.stringify([projectId, key.id, key.createdAt]));
    return read && this.agentKeyUsability(projectId, key).usable ? read : undefined;
  }

  /** 只记录已通过项目访问检查的凭据。普通接口调用、心跳和签发不算接入。 */
  recordProjectSetupRead(projectId: string, keyId: string, environment: 'local' | 'cloud'): boolean {
    const key = this.getAgentKeys(projectId).find(item => item.id === keyId);
    if (!key || !this.agentKeyUsability(projectId, key).usable) return false;
    this.setupReads.set(JSON.stringify([projectId, key.id, key.createdAt]), { at: new Date().toISOString(), environment });
    return true;
  }

  /** Best-effort lastUsedAt stamp. Silent on unknown ids — not worth throwing. */
  touchAgentKeyLastUsed(projectId: string, keyId: string): void {
    const project = (this.state.projects || []).find((p) => p.id === projectId);
    const entry = project?.agentKeys?.find((k) => k.id === keyId);
    if (!entry) return;
    const now = Date.now();
    // 成员日常只用项目 Key，这也算原设备活跃。只更新该连接，不续签普通用户级凭据。
    const device = entry.principalId && entry.issuedByCredentialId
      ? this.getUserCredentials().find(c => c.id === entry.issuedByCredentialId && c.memberScoped)
      : undefined;
    if (device && !this.agentKeyUsability(projectId, entry, now).usable) return;
    const previousExpiry = entry.expiresAt;
    entry.lastUsedAt = new Date(now).toISOString();
    if (device) {
      device.lastUsedAt = entry.lastUsedAt;
      const next = slideExpiry(device.expiresAt, USER_CREDENTIAL_TTL_DAYS, now);
      if (next) device.expiresAt = next;
    }
    // 「用即续」必须在这里兑现：只更新 lastUsedAt 而不推 expiresAt，一直在干活的
    // Agent 也会在第 30 天被锁在门外，而文档与界面都写着用一次就续期。
    // 存量密钥没有 expiresAt —— 不给它凭空造一个，否则等于给永不过期的密钥
    // 强加一个到期日。slideExpiry 少于一天不返回新值，不会把 state 写爆。
    // 用户签发时选定的固定到期日（expiryMode='fixed'）不续期：那是用户的明确
    // 决定，续期等于让「7 天后失效」在每次使用后又推迟 30 天，永远不会失效。
    if (entry.expiresAt && entry.expiryMode !== 'fixed') {
      const next = slideExpiry(entry.expiresAt, PROJECT_CREDENTIAL_TTL_DAYS, now);
      if (next) entry.expiresAt = next;
    }
    // Save is best-effort — a failed save here shouldn't block the request.
    try {
      this.save([
        { kind: 'projects', id: projectId, ...(previousExpiry === entry.expiresAt ? { projectKeyUsed: keyId } : {}) },
        ...(device ? HINT_ACCESS_TIMES : []),
      ]);
    } catch { /* ignore */ }
  }

  // ── 授权申请(Access Request)— 顶层队列,平行于 pendingImports ──

  getIdentityConnections(): IdentityConnection[] {
    return this.state.identityConnections || [];
  }

  addIdentityConnection(item: IdentityConnection): void {
    const now = Date.now();
    const rows = this.state.identityConnections || [];
    const current = rows.filter(r => Date.parse(r.expiresAt) > now);
    const history = rows.filter(r => Date.parse(r.expiresAt) <= now).slice(-50).map(r => ({
      ...r, envelope: undefined, confirmationCodeHash: undefined, loopback: undefined,
      selfService: Boolean(r.selfService || r.loopback || r.expectedAccountId),
    }));
    this.state.identityConnections = [...history, ...current, item];
    this.save(HINT_GLOBAL);
  }

  updateIdentityConnection(id: string, updates: Partial<IdentityConnection>): void {
    const item = this.getIdentityConnections().find(r => r.id === id);
    if (!item) throw new Error('接入申请不存在');
    Object.assign(item, updates);
    this.save(HINT_GLOBAL);
  }

  addAccessRequest(item: AccessRequest): void {
    if (!this.state.accessRequests) this.state.accessRequests = [];
    this.state.accessRequests.push(item);
    this.save(HINT_GLOBAL);
  }

  addTaskAccessRequest(item: TaskAccessRequest): void {
    (this.state.taskAccessRequests ??= []).push(item);
    this.save(HINT_GLOBAL);
  }

  /** 申请者离线后仍关闭过期任务和一次建项目授权，清除待交付明文。 */
  expireBootstrapAccessRequests(now = Date.now()): void {
    const expiredIds: string[] = [];
    for (const item of this.state.taskAccessRequests || []) {
      if (!['pending', 'approved'].includes(item.status) || Date.parse(item.expiresAt || '') > now) continue;
      item.status = 'expired';
      item.decidedAt ??= new Date(now).toISOString();
      expiredIds.push(item.id);
    }
    for (const item of this.state.accessRequests || []) {
      if (item.kind !== 'bootstrap' || item.createdProject
        || !['pending', 'approved'].includes(item.status)) continue;
      const key = (this.state.globalAgentKeys || []).find(k => k.id === item.issuedKeyId);
      const requestDeadline = Date.parse(item.expiresAt || '') || Date.parse(item.createdAt) + 600_000;
      const keyDeadline = Date.parse(key?.expiresAt || '');
      const deadline = item.deliveredAt
        ? keyDeadline || Date.parse(item.deliveredAt) + 300_000
        : Math.min(requestDeadline, keyDeadline || Infinity);
      if (deadline > now && !key?.revokedAt) continue;
      if (key && !key.revokedAt) key.revokedAt = new Date(now).toISOString();
      item.status = 'expired';
      item.decidedAt = new Date(now).toISOString();
      delete item.issuedKeyPlaintext;
      expiredIds.push(item.id);
    }
    if (expiredIds.length) {
      this.save(HINT_GLOBAL);
      const pendingCount = this.listAccessRequests().filter(item => item.status === 'pending').length;
      for (const requestId of expiredIds) cdsEventsBus.publish('access-request.decided', { requestId, status: 'expired', pendingCount });
    }
  }

  listAccessRequests(): AccessInboxItem[] {
    const legacy = this.state.accessRequests || [];
    const tasks = this.state.taskAccessRequests || [];
    return tasks.length ? [...legacy, ...tasks].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : legacy;
  }

  /** 某项目当前 pending 的授权申请数,用于免密发起的限量防刷。 */
  countPendingAccessRequests(projectId: string): number {
    const pending = (r: AccessRequest) => r.projectId === projectId && r.status === 'pending';
    return (this.state.accessRequests || []).filter(pending).length
      + (this.state.taskAccessRequests || []).filter(pending).length;
  }

  getAccessRequest(id: string): AccessInboxItem | undefined {
    return this.state.accessRequests?.find(r => r.id === id) ?? this.state.taskAccessRequests?.find(r => r.id === id);
  }

  updateAccessRequest(id: string, updates: Partial<AccessInboxItem>): void {
    const task = this.state.taskAccessRequests?.find(r => r.id === id);
    if (task) {
      // A decision may update lifecycle fields only. The target, proof and original purpose are immutable.
      const allowed = ['status', 'decidedAt', 'decidedBy', 'approvedByAccountId', 'expiresAt', 'deliveredAt',
        'closedAt', 'closedBy', 'rejectReason'];
      if (Object.keys(updates).some(k => !allowed.includes(k))) throw new Error('Invalid task authorization update');
      Object.assign(task, updates);
      this.save(HINT_GLOBAL);
      return;
    }
    const list = this.state.accessRequests || [];
    const idx = list.findIndex((r) => r.id === id);
    if (idx === -1) throw new Error(`Access request '${id}' not found`);
    list[idx] = { ...list[idx], ...updates };
    this.save(HINT_GLOBAL);
  }

  /** Drop decided access requests older than olderThanMs. Returns dropped count. */
  pruneAccessRequests(olderThanMs: number): number {
    const now = Date.now();
    const keep = (r: AccessRequest) => r.status === 'pending' || !r.decidedAt
      || now - new Date(r.decidedAt).getTime() < olderThanMs;
    const legacy = this.state.accessRequests;
    const tasks = this.state.taskAccessRequests;
    const keptLegacy = legacy?.filter(keep);
    const keptTasks = tasks?.filter(keep);
    const dropped = (legacy?.length ?? 0) - (keptLegacy?.length ?? 0)
      + (tasks?.length ?? 0) - (keptTasks?.length ?? 0);
    if (dropped > 0) {
      if (keptLegacy) this.state.accessRequests = keptLegacy;
      if (keptTasks?.length) this.state.taskAccessRequests = keptTasks;
      else delete this.state.taskAccessRequests;
      this.save(HINT_GLOBAL);
    }
    return dropped;
  }

  // ── Global (bootstrap-equivalent) Agent Keys ──
  //
  // Parallels the project-scoped key storage above but lives at the top
  // level so findAgentKeyForAuth and assertProjectAccess don't treat
  // these as project-scoped. Intended for onboarding a new Agent that
  // needs to create a brand-new project (project-scoped keys cannot).
  // The UI must show a loud warning before issuing one.

  /** Append a GlobalAgentKey. Creates the top-level array on demand. */
  addGlobalAgentKey(entry: GlobalAgentKey): void {
    if (!this.state.globalAgentKeys) this.state.globalAgentKeys = [];
    this.state.globalAgentKeys.push(entry);
    this.save(HINT_GLOBAL);
  }

  /** List all GlobalAgentKey entries (revoked entries included for audit). */
  getGlobalAgentKeys(): GlobalAgentKey[] {
    return this.state.globalAgentKeys || [];
  }

  /**
   * Mark a global key revoked. Keeps the entry so the audit trail
   * (who signed, when, last used) survives. Returns true on match,
   * false otherwise.
   */
  revokeGlobalAgentKey(keyId: string): boolean {
    if (!this.state.globalAgentKeys) return false;
    const entry = this.state.globalAgentKeys.find((k) => k.id === keyId);
    if (!entry) return false;
    if (!entry.revokedAt) {
      entry.revokedAt = new Date().toISOString();
      this.save(HINT_GLOBAL);
    }
    return true;
  }

  /**
   * Resolve a GlobalAgentKey's effective access scope. Legacy entries (signed
   * before the 2026-07-09 unified-authorization model) have no `access` field
   * and are treated as full admin — bootstrap-equivalent, no regression for
   * existing deployments. See types.ts AgentKeyAccess.
   */
  static resolveGlobalAgentKeyAccess(entry: Pick<GlobalAgentKey, 'access'>): AgentKeyAccess {
    const a = entry.access;
    if (!a) return { canCreateProjects: true, projects: 'all' };
    return {
      canCreateProjects: a.canCreateProjects === true,
      projects: a.projects === 'all' ? 'all' : Array.isArray(a.projects) ? a.projects : [],
    };
  }

  /**
   * Parse an incoming plaintext `cdsg_<suffix>` and find the matching
   * non-revoked GlobalAgentKey. Parallels findAgentKeyForAuth but
   * without the project lookup step — all global keys live in one
   * array. Returns the keyId plus the resolved access scope so the auth
   * layer can enforce it. Returns null on any failure.
   */
  findGlobalAgentKeyForAuth(plaintextKey: string): { keyId: string; access: AgentKeyAccess } | null {
    if (!plaintextKey || !plaintextKey.startsWith('cdsg_')) return null;
    this.expireBootstrapAccessRequests();
    const hash = crypto.createHash('sha256').update(plaintextKey).digest('hex');
    const hashBuf = Buffer.from(hash, 'hex');
    for (const entry of this.state.globalAgentKeys || []) {
      if (!StateService.globalAgentKeyUsability(entry).usable) continue;
      try {
        const entryBuf = Buffer.from(entry.hash, 'hex');
        if (entryBuf.length !== hashBuf.length) continue;
        if (crypto.timingSafeEqual(entryBuf, hashBuf)) {
          return { keyId: entry.id, access: StateService.resolveGlobalAgentKeyAccess(entry) };
        }
      } catch {
        /* malformed hash in state, skip */
      }
    }
    return null;
  }

  /** Best-effort lastUsedAt stamp on a global key. Silent on unknown id. */
  touchGlobalAgentKeyLastUsed(keyId: string): void {
    const entry = (this.state.globalAgentKeys || []).find((k) => k.id === keyId);
    if (!entry) return;
    entry.lastUsedAt = new Date().toISOString();
    try { this.save(HINT_ACCESS_TIMES); } catch { /* ignore */ }
  }

  // ── Pending imports (agent-submitted CDS compose awaiting approval) ──

  getPendingImports(): import('../types.js').PendingImport[] {
    return this.state.pendingImports || [];
  }

  getPendingImport(id: string): import('../types.js').PendingImport | undefined {
    return (this.state.pendingImports || []).find((p) => p.id === id);
  }

  addPendingImport(item: import('../types.js').PendingImport): void {
    if (!this.state.pendingImports) this.state.pendingImports = [];
    this.state.pendingImports.push(item);
    this.save(HINT_GLOBAL);
  }

  updatePendingImport(
    id: string,
    updates: Partial<import('../types.js').PendingImport>,
  ): void {
    const list = this.state.pendingImports || [];
    const idx = list.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`Pending import '${id}' not found`);
    list[idx] = { ...list[idx], ...updates };
    this.save(HINT_GLOBAL);
  }

  /**
   * Prune decided imports older than `olderThanMs` so the state file
   * doesn't grow forever. Called lazily from the list endpoint when
   * the decided count exceeds a small threshold.
   */
  prunePendingImports(olderThanMs: number): number {
    const list = this.state.pendingImports;
    if (!list || list.length === 0) return 0;
    const now = Date.now();
    const kept = list.filter((p) => {
      if (p.status === 'pending') return true;
      if (!p.decidedAt) return true;
      return now - new Date(p.decidedAt).getTime() < olderThanMs;
    });
    const dropped = list.length - kept.length;
    if (dropped > 0) {
      this.state.pendingImports = kept;
      this.save(HINT_GLOBAL);
    }
    return dropped;
  }

  /**
   * GitHub Device Flow token accessors.
   *
   * Authenticated CDS users get an isolated slot keyed by their stable user id.
   * Calls without a user id retain the legacy single-install slot for disabled
   * auth mode and backwards compatibility.
   */
  getGithubDeviceAuth(userId?: string): import('../types.js').GitHubDeviceAuth | undefined {
    const stored = userId
      ? this.state.githubDeviceAuthByUser?.[userId]
      : this.state.githubDeviceAuth;
    if (!stored) return undefined;
    // FU-05: if the token field was sealed (AES-256-GCM) on the way
    // in, unseal it here so consumers always see plaintext. Legacy
    // plaintext tokens short-circuit in unsealToken(). Decryption
    // failures (key rotated, key removed, tampered state.json) are
    // logged and returned as "no auth" so the UI can re-prompt.
    const rawToken = (stored as { token: unknown }).token;
    if (isSealedSecret(rawToken)) {
      try {
        const plain = unsealToken(rawToken);
        return { ...stored, token: plain } as import('../types.js').GitHubDeviceAuth;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[state] failed to unseal github device token${userId ? ` for user ${userId}` : ''} (CDS_SECRET_KEY rotated?):`,
          (err as Error).message,
        );
        return undefined;
      }
    }
    return stored;
  }
  /**
   * UF-01 hardening: set + persist, then await the backing store flush
   * (no-op for JsonBackingStore which is sync, real await for
   * MongoStateBackingStore whose save() is write-behind). Callers on
   * the Device Flow completion path use this to guarantee the token
   * survives a CDS crash immediately after oauth — without the flush
   * the mongo upsert could still be in-flight when the user clicks
   * "clone" and a racing crash would lose the snapshot.
   *
   * Throws if the backing store save fails, so the caller (oauth
   * device-poll) can surface a real error to the UI instead of a
   * fake "ready" status.
   */
  async setGithubDeviceAuth(auth: import('../types.js').GitHubDeviceAuth | null, userId?: string): Promise<void> {
    if (auth) {
      // FU-05: seal the token field with AES-256-GCM before writing
      // to state.json. When CDS_SECRET_KEY is unset, sealToken() is
      // a no-op pass-through and we keep the legacy plaintext shape.
      // The rest of the envelope (login/name/avatarUrl/scopes) stays
      // unsealed so a leaked state.json still lets operators see
      // WHICH github account was connected, just not the token.
      const sealed = sealToken(auth.token);
      const stored = { ...auth, token: sealed as unknown as string };
      if (userId) {
        this.state.githubDeviceAuthByUser = {
          ...(this.state.githubDeviceAuthByUser || {}),
          [userId]: stored,
        };
      } else {
        this.state.githubDeviceAuth = stored;
      }
    } else {
      if (userId) {
        if (this.state.githubDeviceAuthByUser) {
          delete this.state.githubDeviceAuthByUser[userId];
          if (Object.keys(this.state.githubDeviceAuthByUser).length === 0) {
            delete this.state.githubDeviceAuthByUser;
          }
        }
      } else {
        delete this.state.githubDeviceAuth;
      }
    }
    this.save();
    // If the backing store exposes a flush() method (Mongo write-behind),
    // await it so any upsert failure surfaces here rather than getting
    // swallowed on the async chain. JsonBackingStore has no flush(), so
    // this is a no-op there.
    const maybeFlush = (this.backingStore as { flush?: () => Promise<void> }).flush;
    if (typeof maybeFlush === 'function') {
      await maybeFlush.call(this.backingStore);
    }
  }

  /**
   * Resolve the absolute git repo root to use for operations on a given
   * project. Returns `project.repoPath` when set (post-G1 multi-repo),
   * else `fallback` (typically `CdsConfig.repoRoot` — the single host
   * bind-mounted repo that the legacy 'default' project has used since
   * day one).
   *
   * Centralizing this resolution in one helper means every worktree /
   * branch call-site can stay agnostic of whether a project has been
   * cloned into its own directory or is still piggy-backing on the
   * legacy repoRoot.
   *
   * When projectId is falsy (e.g. a pre-P4 branch with no projectId
   * field) we fall back to `fallback` directly — same reasoning as
   * getBranchesForProject treating missing projectId as 'default'.
   */
  getProjectRepoRoot(projectId: string | undefined, fallback: string): string {
    if (!projectId) return fallback;
    const project = this.getProject(projectId);
    return project?.repoPath || fallback;
  }

  /** For shared projects, use the bound checkout unless this is the legacy project. */
  getProjectSourceRoot(projectId: string, fallback: string): string | undefined {
    const project = this.getProject(projectId);
    return project?.repoPath || (project?.agentKeyCollaboration && !project.legacyFlag ? undefined : fallback);
  }

  // ── FU-04: worktree layout migration bookkeeping ──

  /** Current layout version stamped in state.json (undefined = legacy flat). */
  getWorktreeLayoutVersion(): number | undefined {
    return this.state.worktreeLayoutVersion;
  }

  /** Bump the stamp so subsequent boots skip the one-shot migration. */
  setWorktreeLayoutVersion(version: number): void {
    this.state.worktreeLayoutVersion = version;
  }

  /**
   * FU-04 helper: rewrite a branch's worktree path. Used by the
   * migration to point legacy entries at their new nested location
   * without going through the full updateBranchMeta() API (which
   * doesn't know about worktreePath, intentionally — it's a
   * structural field, not user metadata).
   */
  setBranchWorktreePath(branchId: string, worktreePath: string): void {
    const branch = this.state.branches[branchId];
    if (!branch) return;
    worktreePathActivity.assertClaimable([worktreePath]);
    branch.worktreePath = worktreePath;
  }

  // ── Project-scoped views (P4 Part 3a) ──
  //
  // These helpers return slices of the existing collections filtered by
  // projectId. They are read-only wrappers; the underlying state.json
  // shape stays the same (flat collections), which means the existing
  // legacy code paths (getAllBranches / getBuildProfiles etc.) continue
  // to work unchanged. Part 3b adds project-scoped routes that call
  // these helpers via a middleware that injects `req.project`.
  //
  // Contract: a missing projectId on an entry is treated as 'default'.
  // The migration above ensures that case doesn't happen in practice,
  // but the helpers are defensive so unit tests can exercise them
  // against handcrafted state without running through load().

  getBranchesForProject(projectId: string): BranchEntry[] {
    return Object.values(this.state.branches || {}).filter(
      (b) => (b.projectId || 'default') === projectId,
    );
  }

  getBuildProfilesForProject(projectId: string): BuildProfile[] {
    const project = this.getProject(projectId);
    if (project?.deliveryMode === 'managed') return project.managedProfiles || [];
    const profiles = (this.state.buildProfiles || []).filter(
      (p) => (p.projectId || 'default') === projectId,
    );
    return githubExpressLocked(project) ? profiles.map(expressBaseline) : profiles;
  }

  /** Preview the same upserts and orphan fallback as import, without publishing metadata. */
  previewImportedProfiles(incoming: readonly BuildProfile[]): BuildProfile[] {
    const profiles = new Map(this.getBuildProfiles().map(profile => [profile.id, structuredClone(profile)]));
    for (const profile of incoming) {
      const existing = profiles.get(profile.id);
      const next = {...existing, ...structuredClone(profile)} as BuildProfile;
      if (!existing && !next.projectId) next.projectId = this.resolveOrphanFallbackProject()?.id ?? 'default';
      profiles.set(profile.id, githubExpressLocked(this.getProject(next.projectId)) ? expressBaseline(next) : next);
    }
    return [...profiles.values()];
  }

  previewImportedProfilesForProject(projectId: string, incoming: readonly BuildProfile[]): BuildProfile[] {
    if (this.getProject(projectId)?.deliveryMode === 'managed') {
      return structuredClone(this.getBuildProfilesForProject(projectId));
    }
    return this.previewImportedProfiles(incoming).filter(profile => (profile.projectId || 'default') === projectId);
  }

  /**
   * 这条分支**实际要部署**的服务清单 = 项目级 profiles(稳定底座) + 本分支临时额外服务
   * (branch.extraProfiles)。没声明额外服务的分支 = 项目 profiles 原样(老行为零回归)。
   * 合并规则见 mergeBranchProfiles(额外项只能 ADD 新 id,撞项目 id 以项目为准)。部署 + 资源/拓扑
   * 展示都走这一函,保证「分支额外服务」在哪都一致可见,且天生 scoped 在本分支。
   */
  getEffectiveProfilesForBranch(branch: BranchEntry): BuildProfile[] {
    return mergeBranchProfiles(
      this.getBuildProfilesForProject(branch.projectId || 'default'),
      branch,
    );
  }

  /** Opaque compare-and-set token: configuration values never leave this method. */
  getBranchServiceIsolationRevision(branch: BranchEntry): string {
    return storageProvisionDigest({
      projectId: branch.projectId, profiles: this.getBuildProfilesForProject(branch.projectId),
      extraProfiles: branch.extraProfiles || [], overrides: branch.profileOverrides || {},
      excluded: branch.excludedProjectProfileIds || [],
      retired: retiredExtraIds(branch), retiredAt: branch.retiredExtraProfilesAt,
      archive: branch.archive, snapshot: branch.retirementSnapshotDigest,
      retiredPending: branch.retirementNeedsDeploy, accessed: branch.lastAccessedAt,
      branch: [branch.id, branch.branch, branch.createdAt],
      services: Object.entries(branch.services || {}).map(([id, s]) => [id, s.containerId, s.containerName, s.status]),
      operations: [branch.lastDeploymentRunId, branch.lastDeployStartedAt],
    });
  }

  /** One atomic branch-only change; no deployment, container or volume operation. */
  setBranchServiceIsolation(branchId: string, input: {
    expectedRevision: string; excludedProjectProfileIds: string[];
    retireExtraProfileIds?: string[];
    retirementSnapshotId?: string;
    dependsOnOverrides?: Record<string, string[] | null>;
  }, runtimeEnv: { jwtIssuer: string; previewHost?: string } = { jwtIssuer: 'cds' }): BranchEntry {
    const branch = this.getBranch(branchId);
    if (!branch) throw new Error('分支不存在');
    if (input.expectedRevision !== this.getBranchServiceIsolationRevision(branch)) throw new Error('分支配置已变化，请重新读取');
    if (branch.status !== 'idle' || branch.deleting || branch.remoteDeployment
      || Object.values(branch.services || {}).some(s => s.status !== 'stopped')) {
      throw new Error('须先停止并对账本分支全部操作');
    }
    if (!Array.isArray(input.excludedProjectProfileIds)
      || input.excludedProjectProfileIds.some(id => !isValidExtraProfileId(id))) throw new Error('排除清单必须是服务标识数组');
    const candidate = structuredClone(branch);
    candidate.excludedProjectProfileIds = [...input.excludedProjectProfileIds];
    const retire = input.retireExtraProfileIds;
    if (input.retirementSnapshotId !== undefined && !retire) throw new Error('只能为退役操作保留配置快照');
    if (retire !== undefined) {
      if (!Array.isArray(retire) || !retire.length || retire.some(id => !isValidExtraProfileId(id))
        || retire.length > (branch.extraProfiles?.length || 0)) throw new Error('请指定要退役的分支额外服务');
      if (branch.executorId || branch.mirror || branch.buildQueue || branch.maintenanceDeferredDeploy
        || branch.pinnedByUser || branch.pinnedCommit || branch.isColorMarked || branch.userPin || branch.colorMarkPin
        || branch.configPinReview || branch.isFavorite || branch.customDomains?.length
        || [branch.id, branch.branch].includes(this.getDefaultBranchFor(branch.projectId) || '')
        || /^(?:main|master)$/i.test(branch.branch) || Object.keys(branch.replicaSets || {}).length
        || branch.replicaPlans?.length || Object.values(branch.services || {}).some(s => s.pendingRuntime)) {
        throw new Error('仅支持已停用、无保护和在途操作的本机普通预览');
      }
      if (input.retirementSnapshotId !== undefined || branch.archive || branch.retirementSnapshotDigest) {
        const snapshot = typeof input.retirementSnapshotId === 'string' && this.getConfigSnapshot(input.retirementSnapshotId);
        // Moving retired declarations to the tail changes order, never their content.
        // A later operation may use a fresh proof without unpinning the original backup.
        const contents = (rows: BuildProfile[] = []) => storageProvisionDigest(
          branch.retirementSnapshotDigest ? rows.map(p => storageProvisionDigest(p)).sort() : rows);
        if (!snapshot || snapshot.projectId !== branch.projectId || snapshot.trigger !== 'manual'
          || contents(snapshot.payload.branchConfigs?.[branch.id]?.extraProfiles) !== contents(branch.extraProfiles)
          || (branch.retirementSnapshotDigest && !this.getConfigSnapshots(branch.projectId)
            .some(s => s.trigger === 'manual' && storageProvisionDigest(s.id) === branch.retirementSnapshotDigest))) {
          throw new Error('请提供包含本分支当前额外服务的项目手动快照');
        }
        const pins = this.retirementSnapshotDigests();
        candidate.retirementSnapshotDigest ??= storageProvisionDigest(snapshot.id);
        pins.add(candidate.retirementSnapshotDigest);
        if (pins.size >= StateService.CONFIG_SNAPSHOT_LIMIT) throw new Error('请至少保留一个普通快照位置');
      }
      const extra = branch.extraProfiles || [];
      const previous = retiredExtraIds(branch);
      const selected = new Set([...previous, ...retire]);
      if (selected.size !== previous.length + retire.length
        || retire.some(id => !extra.some(p => p.id === id))) throw new Error('退役标识须为尚未退役的额外服务且不能重复');
      const keep = extra.filter(p => selected.has(p.id));
      candidate.extraProfiles = [...extra.filter(p => !selected.has(p.id)), ...keep];
      candidate.retiredExtraCount = keep.length;
      candidate.retiredExtraDigest = retirementDigest(keep.map(p => p.id));
      candidate.retiredExtraProfilesAt = new Date().toISOString();
      candidate.retirementNeedsDeploy = true;
    }
    const changes = input.dependsOnOverrides || {};
    if (typeof changes !== 'object' || Array.isArray(changes)) throw new Error('依赖覆盖必须是对象');
    const available = new Set(mergeBranchProfiles(this.getBuildProfilesForProject(branch.projectId),
      { ...branch, excludedProjectProfileIds: [] }).map(p => p.id));
    for (const [id, deps] of Object.entries(changes)) {
      if (!available.has(id) || !isValidExtraProfileId(id) || candidate.excludedProjectProfileIds.includes(id)
        || retiredExtraIds(candidate).includes(id)
        || (deps !== null && (!Array.isArray(deps) || new Set(deps).size !== deps.length || deps.some(d => !isValidExtraProfileId(d))))) {
        throw new Error('依赖覆盖包含非法服务或依赖');
      }
      candidate.profileOverrides ||= {};
      const override = { ...candidate.profileOverrides[id] };
      if (deps === null) delete override.dependsOn;
      else override.dependsOn = [...deps];
      candidate.profileOverrides[id] = override;
    }
    for (const id of candidate.excludedProjectProfileIds) {
      if (branch.services?.[id] || branch.replicaSets?.[id]) throw new Error('被排除服务仍有容器或复制集记录，请先对账');
    }
    // Resolve once under the same operation lease, immediately before committing
    // the draft. Never return merged variables, template names or credentials.
    let effective: Map<string, string[]> | undefined;
    if (retire) {
      try {
        const result = resolveBranchEnvLayers(this, candidate, runtimeEnv);
        if (result.profiles.some(r => r.envError != null)) throw new Error('unresolved');
        effective = new Map(result.profiles.map(r => [r.baseline.id, r.provenance.map(v => v.value)]));
      } catch { throw new Error('无法核对运行环境，请先检查配置及所需的基础设施'); }
    }
    this.assertProfileStorageDeclarationsPreserved([candidate], undefined, effective);
    if (candidate.excludedProjectProfileIds.length) branch.excludedProjectProfileIds = candidate.excludedProjectProfileIds;
    else delete branch.excludedProjectProfileIds;
    if (Object.keys(changes).length) branch.profileOverrides = candidate.profileOverrides;
    if (retire) {
      branch.extraProfiles = candidate.extraProfiles;
      branch.retiredExtraCount = candidate.retiredExtraCount;
      branch.retiredExtraDigest = candidate.retiredExtraDigest;
      branch.retiredExtraProfilesAt = candidate.retiredExtraProfilesAt;
      if (candidate.retirementSnapshotDigest) branch.retirementSnapshotDigest = candidate.retirementSnapshotDigest;
      branch.retirementNeedsDeploy = true;
    }
    try { this.save([{ kind: 'branches', id: branch.id }]); }
    catch { throw new Error('service_isolation_save_unconfirmed'); }
    return branch;
  }

  /**
   * 设置/清空一条分支的临时额外服务(branch-local)。空数组 = 清空(回到纯项目底座)。
   * 非法 id 的额外项被丢弃。仅改这一条分支,不碰项目 profiles、不碰别的分支。
   */
  setBranchExtraProfiles(branchId: string, extraProfiles: BuildProfile[]): BranchEntry | null {
    const branch = this.getBranch(branchId);
    if (!branch) return null;
    const sanitized = (extraProfiles || []).filter(
      (p) => p && isValidExtraProfileId(p.id),
    );
    if (githubExpressLocked(this.getProject(branch.projectId))) {
      for (const extra of sanitized) assertExpressDefinition(extra);
    }
    const retired = new Set(retiredExtraIds(branch));
    const retained = branch.extraProfiles?.filter(p => retired.has(p.id)) || [];
    if (sanitized.some(p => retired.has(p.id))) throw new Error('已退役的标识不可复用');
    sanitized.push(...retained);
    this.assertProfileStorageDeclarationsPreserved([{...branch,extraProfiles:sanitized}]);
    if (sanitized.length === 0) {
      delete branch.extraProfiles;
    } else {
      branch.extraProfiles = sanitized;
    }
    this.save([{ kind: 'branches', id: branchId }]);
    return branch;
  }

  getInfraServicesForProject(projectId: string): InfraService[] {
    return (this.state.infraServices || []).filter(
      (s) => classifyInfraScope(s) === 'project' && (s.projectId || 'default') === projectId,
    );
  }

  getRoutingRulesForProject(projectId: string): RoutingRule[] {
    return (this.state.routingRules || []).filter(
      (r) => (r.projectId || 'default') === projectId,
    );
  }

  // ── Custom environment variables (scoped: _global + per-project) ──
  //
  // Storage lives in this.state.customEnv as a nested map:
  //   { _global: {...}, <projectId>: {...} }
  // `_global` 默认只供 CDS 控制面使用。只有 project.inheritGlobalEnv=true 时
  // 才作为项目基线；项目自己的值始终优先。
  //
  // Callers usually fall into one of three cases:
  //   1. Startup / server-wide config  → pass nothing → global-only view
  //   2. Deploy path                   → pass projectId → merged view
  //                                      ({ ..._global, ...project })
  //   3. Settings UI                   → use the Raw accessor to read the
  //                                      full scoped map, or pass an
  //                                      explicit projectId to overwrite
  //                                      one bucket.

  /**
   * Merged custom env for a given scope.
   * - projectId omitted → just legacy `_global` bucket (pre-P4 behaviour)
   * - projectId supplied → 项目层叠加，**靠后的层级覆盖靠前**：
   *     ① state.customEnv['_global']            ← 仅 inheritGlobalEnv=true 时加入
   *     ② state.customEnv[<projectId>]          ← 旧 project-scope bucket
   *     ③ project.customEnv                     ← P5 新位（per-project 主存）
   *
   *   即「项目自己的值优先于旧 _global 值」，符合用户在 PR_A 设计期
   *   明确确认的语义。等 PR_A.5 迁移脚本把 ①② 抄进 ③ 后，①② 自然
   *   清空，本函数行为不变。
   */
  getCustomEnv(projectId?: string): Record<string, string> {
    const store = this.state.customEnv || {};
    const global = store[GLOBAL_ENV_SCOPE] || {};
    if (!projectId || projectId === GLOBAL_ENV_SCOPE) {
      return { ...global };
    }
    const project = this.getProject(projectId);
    const legacyProjectScope = store[projectId] || {};
    const inheritedGlobal = project?.inheritGlobalEnv === true ? global : {};
    return { ...inheritedGlobal, ...legacyProjectScope, ...(project?.customEnv || {}) };
  }

  /**
   * Full scoped map (for Settings UI / `GET /api/env?scope=_all`).
   *
   * 2026-04-27 (Codex P1 review): PR_A 之后 setCustomEnv* 把 scope=projectId
   * 的写入路由到了 project.customEnv，state.customEnv 里的对应 bucket 不再
   * 增长。如果 raw 视图仅返回 state.customEnv，UI 看到的会是 stale/empty —
   * "刚 PUT 过的 env GET 不到"。这里把 project.customEnv 投影进去合成完整视图。
   *
   * 返回的是 SHALLOW CLONE（每个 scope bucket 是新对象），确保调用方误改不会
   * 反向污染内部 state。callers should not mutate the return value directly。
   */
  getCustomEnvRaw(): CustomEnvStore {
    if (!this.state.customEnv) this.state.customEnv = { [GLOBAL_ENV_SCOPE]: {} };
    if (!this.state.customEnv[GLOBAL_ENV_SCOPE]) this.state.customEnv[GLOBAL_ENV_SCOPE] = {};
    const merged: CustomEnvStore = {};
    for (const [scope, bucket] of Object.entries(this.state.customEnv)) {
      merged[scope] = { ...bucket };
    }
    for (const project of this.state.projects || []) {
      if (project.customEnv && Object.keys(project.customEnv).length > 0) {
        // project.customEnv 是 PR_A 起的主存；与 state.customEnv[<projectId>]
        // 同 scope 时 project 值赢（与 getCustomEnv 4 层叠加语义一致）
        merged[project.id] = { ...(merged[project.id] || {}), ...project.customEnv };
      }
    }
    return merged;
  }

  /**
   * Just one scope's vars (no merging). Returns empty object on unknown scope.
   *
   * PR_A 之后路由规则（与 setCustomEnv 对称）：
   *   - scope === '_global' → state.customEnv['_global']（旧 bucket）
   *   - scope === <projectId> → project.customEnv（PR_A 新位）
   *     若 project.customEnv 缺失，回退到旧 state.customEnv[scope]
   *   - 其它 scope → state.customEnv[scope]
   * 这一致性是必须的：写走 project.customEnv，读如果还看老 bucket
   * 就会出现 "刚写的 env get 不到" 的回归（custom-env-scope 单测）。
   */
  getCustomEnvScope(scope: string = GLOBAL_ENV_SCOPE): Record<string, string> {
    const project = this.environmentProject(scope);
    if (project?.customEnv) return { ...project.customEnv };
    const scopes = this.state.customEnv;
    return scopes && Object.hasOwn(scopes, scope) ? { ...scopes[scope] } : {};
  }

  /** Project environment callers use canonical IDs. A branch ID can match a project slug. */
  private environmentProject(scope: string): Project | undefined {
    if (scope === GLOBAL_ENV_SCOPE) return undefined;
    const project = this.getProject(scope);
    if (project?.id !== scope) return undefined;
    const branch = this.getBranch(scope);
    if (branch && (branch.projectId || 'default') !== project.id) {
      throw new Error('环境变量范围同时匹配两个项目');
    }
    return project;
  }

  /**
   * Replace the entire bucket for a scope. scope='_global' by default.
   *
   * 路由约定（PR_A 后）：
   *   - scope = '_global' → state.customEnv['_global']（旧全局 bucket，将被
   *     PR_A.5 迁移脚本逐渐清空，写入仅供 legacy 调用方兼容）
   *   - scope 等于某个 project.id → project.customEnv（per-project 主存）
   *   - 其它字符串 → state.customEnv[scope]（branch-scoped overrides 等
   *     非项目桶，原样保留）
   */
  setCustomEnv(env: Record<string, string>, scope: string = GLOBAL_ENV_SCOPE): void {
    const project = this.environmentProject(scope);
    if (project) {
      project.customEnv = { ...env };
      project.updatedAt = new Date().toISOString();
      return;
    }
    if (!this.state.customEnv) this.state.customEnv = { [GLOBAL_ENV_SCOPE]: {} };
    this.state.customEnv[scope] = { ...env };
  }

  /** Upsert a single var in the given scope. 路由规则同 setCustomEnv。 */
  setCustomEnvVar(key: string, value: string, scope: string = GLOBAL_ENV_SCOPE): void {
    const project = this.environmentProject(scope);
    if (project) {
      if (!project.customEnv) project.customEnv = {};
      project.customEnv[key] = value;
      project.updatedAt = new Date().toISOString();
      return;
    }
    if (!this.state.customEnv) this.state.customEnv = { [GLOBAL_ENV_SCOPE]: {} };
    if (!this.state.customEnv[scope]) this.state.customEnv[scope] = {};
    this.state.customEnv[scope][key] = value;
  }

  /** Remove a single var from the given scope. 路由规则同 setCustomEnv。 */
  removeCustomEnvVar(key: string, scope: string = GLOBAL_ENV_SCOPE): void {
    const project = this.environmentProject(scope);
    if (project?.customEnv) {
      delete project.customEnv[key];
      project.updatedAt = new Date().toISOString();
      return;
    }
    const bucket = (this.state.customEnv || {})[scope];
    if (!bucket) return;
    delete bucket[key];
  }

  /** Drop an entire project bucket (used when a project is deleted). */
  dropCustomEnvScope(scope: string): void {
    if (!this.state.customEnv || scope === GLOBAL_ENV_SCOPE) return;
    delete this.state.customEnv[scope];
  }

  /**
   * 清空所有 scope 下的自定义环境变量。给 replace-all 导入用 —— 导入前
   * 要把所有旧变量扫掉，防止 replace 其实只是"名字没冲突就混在一起"。
   */
  clearAllCustomEnv(): void {
    this.state.customEnv = { [GLOBAL_ENV_SCOPE]: {} } as CustomEnvStore;
  }

  // ── Phase 8 — env metadata + project defaultEnv ──

  /**
   * 项目级 env metadata(三色:auto / required / infra-derived)。
   * 给 deploy block + UI 弹窗用,详见 EnvMeta 类型注释。
   * 系统级 scope (`_global`) 不支持 envMeta — 系统级变量没有"必填弹窗"概念。
   */
  getEnvMeta(projectId: string): Record<string, import('../types.js').EnvMeta> {
    const project = this.getProject(projectId);
    return project?.envMeta ? { ...project.envMeta } : {};
  }

  setEnvMeta(projectId: string, meta: Record<string, import('../types.js').EnvMeta>): void {
    const project = this.getProject(projectId);
    if (!project) return;
    project.envMeta = { ...meta };
    project.updatedAt = new Date().toISOString();
  }

  upsertEnvMetaEntry(projectId: string, key: string, meta: import('../types.js').EnvMeta): void {
    const project = this.getProject(projectId);
    if (!project) return;
    if (!project.envMeta) project.envMeta = {};
    project.envMeta[key] = meta;
    project.updatedAt = new Date().toISOString();
  }

  /**
   * 补齐项目里声明为 `generate: secret` 但还没有值的内部密钥，返回本次新生成的 key。
   *
   * 这类密钥只在两个服务之间对暗号（例如 api 调设计执行服务），没有人需要知道它的值，
   * 让用户去生成一把再粘贴回来是纯粹的转嫁。已有值（含用户显式填写的）一律不动，
   * 生成后写进项目 env，项目内所有分支共用同一把，后续部署不再重生成。
   * 值只进 state，不进日志；调用方负责 save()。
   */
  ensureGeneratedEnvKeys(projectId: string): string[] {
    const project = this.getProject(projectId);
    if (!project?.envMeta) return [];
    const mergedEnv = this.getCustomEnv(projectId);
    const generated: string[] = [];
    for (const [key, meta] of Object.entries(project.envMeta)) {
      if (meta.generate !== 'secret') continue;
      const current = mergedEnv[key];
      if (current && current.trim() && !isPlaceholderValue(current)) continue;
      this.setCustomEnvVar(key, crypto.randomBytes(32).toString('base64url'), projectId);
      generated.push(key);
    }
    return generated;
  }

  /**
   * 列出当前项目所有 kind='required' 但 value 为空 / 仍是 TODO 占位符的 env keys。
   * deploy 路由用此判断是否 block。返回空数组 = 全部填齐,可以 deploy。
   *
   * Bugbot fix(PR #521 第二轮):用 getCustomEnv(projectId) 而非裸
   * project.customEnv,与 deploy 时实际注入容器的 env 集合一致。
   *
   * Bugbot fix(PR #521 第四轮):同时检测 TODO 占位符 — cdscli 生成的
   * AI_ACCESS_KEY 默认值 "TODO: 请填写实际值" 会被注入到 customEnv,
   * 上一轮 fix 只查 trim 空 → 看到非空就放行 → 占位符 silently 进容器。
   * 与 cdscli._classify_env_kind 的 _REQUIRED_VALUE_MARKERS 保持一致。
   */
  getMissingRequiredEnvKeys(projectId: string): string[] {
    const project = this.getProject(projectId);
    if (!project?.envMeta) return [];
    const mergedEnv = this.getCustomEnv(projectId);
    const missing: string[] = [];
    const alternativeGroups = new Map<string, Map<string, string[]>>();
    const hasValue = (key: string): boolean => {
      const value = mergedEnv[key];
      return Boolean(value && value.trim() && !isPlaceholderValue(value));
    };
    for (const [key, meta] of Object.entries(project.envMeta)) {
      if (meta.kind !== 'required') continue;
      if (meta.requiredGroup && meta.requiredOption) {
        const options = alternativeGroups.get(meta.requiredGroup) ?? new Map<string, string[]>();
        const keys = options.get(meta.requiredOption) ?? [];
        keys.push(key);
        options.set(meta.requiredOption, keys);
        alternativeGroups.set(meta.requiredGroup, options);
      } else if (!hasValue(key)) {
        missing.push(key);
      }
    }
    for (const options of alternativeGroups.values()) {
      if ([...options.values()].some((keys) => keys.every(hasValue))) continue;
      // 优先提示用户已经开始填写的那一套；完全没填时按 compose 声明顺序提示第一套。
      const preferred = [...options.values()].sort((a, b) => (
        b.filter(hasValue).length - a.filter(hasValue).length
      ))[0] ?? [];
      missing.push(...preferred.filter((key) => !hasValue(key)));
    }
    return missing;
  }

  /**
   * 项目级默认 env(给新分支创建时拷贝用,见 Project.defaultEnv 注释)。
   */
  getDefaultEnv(projectId: string): Record<string, string> {
    const project = this.getProject(projectId);
    return project?.defaultEnv ? { ...project.defaultEnv } : {};
  }

  setDefaultEnv(projectId: string, env: Record<string, string>): void {
    const project = this.getProject(projectId);
    if (!project) return;
    project.defaultEnv = { ...env };
    project.updatedAt = new Date().toISOString();
  }

  // The default view remains bounded. Explicit export can also read earlier facts, up to the storage budget.
  private static readonly ENV_AUDIT_MAX_ENTRIES = 200;
  private static readonly ENV_AUDIT_RETENTION_MS = 365 * 86_400_000;

  appendEnvChangeLog(
    projectId: string,
    entry: Omit<import('../types.js').EnvChangeLogEntry, 'ts'>,
  ): StateSaveHint | undefined {
    const now = new Date();
    const row = { ts: now.toISOString(), ...entry };
    if (projectId === '_global') {
      this.state.globalEnvironmentChangeLog = this.compactEnvChangeLog('_global', [...this.state.globalEnvironmentChangeLog ?? [], row]);
      return { kind: 'global' };
    }
    const project = this.getProject(projectId);
    if (!project) return;
    project.envChangeLog = this.compactEnvChangeLog(project.id, [...project.envChangeLog ?? [], row]);
    project.updatedAt = now.toISOString();
    return { kind: 'projects', id: project.id };
  }

  private compactEnvChangeLog(scope: string, rows: import('../types.js').EnvChangeLogEntry[]): import('../types.js').EnvChangeLogEntry[] {
    const { entries, removed } = compactEnvironmentAudit(rows);
    if (removed) console.warn(`  [env-audit] ${scope} 的配置变更留痕超过容量上限，已移除最旧的 ${removed} 条，保留 ${entries.length} 条。`);
    return entries;
  }

  /** 存量留痕没有容量上限，可能已接近单份文档的存储上限。启动时收敛，让项目恢复可保存。 */
  private compactEnvChangeLogsOnLoad(): void {
    let changed = false;
    for (const project of this.state.projects ?? []) {
      if (!project.envChangeLog) continue;
      const compacted = this.compactEnvChangeLog(project.id, project.envChangeLog);
      if (compacted === project.envChangeLog) continue;
      project.envChangeLog = compacted;
      changed = true;
    }
    const globalLog = this.state.globalEnvironmentChangeLog;
    if (globalLog) {
      const compacted = this.compactEnvChangeLog('_global', globalLog);
      if (compacted !== globalLog) { this.state.globalEnvironmentChangeLog = compacted; changed = true; }
    }
    if (changed) this.saveStartupConfiguration();
  }

  recordEnvironmentAuditEffect(run: DeploymentRun): void {
    this.recordEnvironmentAuditEffects([run]);
  }

  /** Replay successful runs in caller order. Only frozen event IDs can settle an audit fact. */
  recordEnvironmentAuditEffects(runs: readonly DeploymentRun[]): void {
    type Fact = import('../shared/engineering-planning.js').EnvAuditFact;
    const indexes = new Map<Project, Map<string, Fact[]>>();
    const targets: { project: Project; runId: string; branchId: string; at: string; ids: string[] }[] = [];
    for (const run of runs) {
      if (run.status !== 'running' || !run.finishedAt || !run.environmentAuditIds?.length) continue;
      const project = this.getProject(run.projectId);
      if (!project?.envChangeLog) continue;
      let index = indexes.get(project);
      if (!index) indexes.set(project, index = new Map());
      for (const id of run.environmentAuditIds) if (!index.has(id)) index.set(id, []);
      targets.push({ project, runId: run.id, branchId: run.branchId, at: run.finishedAt, ids: run.environmentAuditIds });
    }
    for (const [project, index] of indexes) {
      for (const entry of project.envChangeLog!) {
        for (const fact of entry.facts ?? []) {
          if (fact.effect.state === 'pending') index.get(fact.eventId)?.push(fact);
        }
      }
    }
    const changed = new Set<string>();
    for (const { project, runId, branchId, at, ids } of targets) {
      const index = indexes.get(project)!;
      for (const id of ids) {
        for (const fact of index.get(id)!) {
          if (fact.effect.state !== 'pending' || (fact.branchId && fact.branchId !== branchId)) continue;
          fact.effect = { state: 'effective', runId, at };
          project.updatedAt = at;
          changed.add(project.id);
        }
      }
    }
    if (changed.size) this.save([...changed].map(id => ({ kind: 'projects', id })));
  }

  getEnvChangeLog(projectId: string, includeArchive = false, legacyLimit = StateService.ENV_AUDIT_MAX_ENTRIES): import('../types.js').EnvChangeLogEntry[] {
    const entries = (projectId === '_global' ? this.state.globalEnvironmentChangeLog : this.getProject(projectId)?.envChangeLog) ?? [];
    if (includeArchive) return [...entries];
    const cutoff = Date.now() - StateService.ENV_AUDIT_RETENTION_MS;
    const legacy = new Set(entries.filter(row => !row.facts).slice(-legacyLimit));
    return entries.filter(row => row.facts ? Date.parse(row.ts) >= cutoff : legacy.has(row));
  }

  // ── Infrastructure services ──

  getInfraServices(): InfraService[] {
    return this.state.infraServices;
  }

  /**
   * Global-scope infra lookup — returns the FIRST match across all
   * projects. Kept for back-compat with legacy callers that don't
   * know the projectId (e.g. older Dashboard polls). New code should
   * prefer `getInfraServiceForProject(projectId, id)` so two projects
   * can each have their own `mongodb` without collision.
   */
  getInfraService(id: string): InfraService | undefined {
    return this.state.infraServices.find(s => s.id === id);
  }

  /**
   * All PROJECT-scoped infra services (across every project) sharing this id.
   * Two projects can each own a catalog-created `postgres`. Secret-revealing
   * data/backup endpoints use this to detect an ambiguous bare id and refuse to
   * guess (400) when the caller omits ?project=, instead of silently hitting the
   * global first-match against the wrong tenant. See PR #711 review.
   */
  getProjectInfraServicesById(id: string): InfraService[] {
    return (this.state.infraServices || []).filter(
      (s) => s.id === id && classifyInfraScope(s) === 'project',
    );
  }

  /**
   * Project-scoped infra lookup. Uses the composite key (projectId, id)
   * so the legacy project's `mongodb` and a fork project's `mongodb`
   * are distinct entries. A service with no projectId is treated as
   * belonging to the 'default' (legacy) project for back-compat.
   */
  getInfraServiceForProjectAndId(projectId: string, id: string): InfraService | undefined {
    return this.state.infraServices.find(
      s => s.id === id && (s.projectId || 'default') === projectId,
    );
  }

  addInfraService(service: InfraService): void {
    const key=JSON.stringify([service.projectId,service.id]);
    if (this.storageProvisionDrafts.has(key) || this.state.storageProvisionPublications?.[key]
      || this.getStorageBirthsForService(service.projectId,service.id).length) throw new Error('storage_provision_unconfirmed');
    service.scope = classifyInfraScope(service);
    if (service.scope === 'system') {
      service.projectId = SYSTEM_PROJECT_ID;
    }
    // PR_B.1: 兜底到 legacy project 的真实 id（不是硬编码 'default'）。
    const projectId = service.projectId || this.resolveOrphanFallbackProject()?.id || 'default';
    // Uniqueness is (projectId, id), NOT just id — otherwise two
    // projects can't each register `mongodb`. This matches the
    // buildProfile uniqueness fix from commit 6a86b01.
    if (this.state.infraServices.some(s => s.id === service.id && (s.projectId || 'default') === projectId)) {
      throw new Error(`基础设施服务 "${service.id}" 在项目 "${projectId}" 中已存在`);
    }
    service.projectId = projectId;
    this.state.infraServices.push(service);
  }

  updateInfraService(id: string, updates: Partial<InfraService>, projectId?: string): void {
    // When projectId is supplied, scope the update to (projectId, id);
    // otherwise fall back to the legacy global find-first behaviour.
    const idx = projectId
      ? this.state.infraServices.findIndex(s => s.id === id && (s.projectId || 'default') === projectId)
      : this.state.infraServices.findIndex(s => s.id === id);
    if (idx === -1) throw new Error(`基础设施服务 "${id}" 不存在`);
    const previous = this.state.infraServices[idx], candidate = {...previous,...updates};
    const pid = previous.projectId || 'default', key = JSON.stringify([pid,id]);
    const retained = this.getStorageBirthsForService(pid,id).length || this.storageProvisionDrafts.has(key)
      || this.state.storageProvisionPublications?.[key] || previous.volumes?.some(v=>v.storage !== undefined);
    const declaration = (s: InfraService) => ({id:s.id,projectId:s.projectId || 'default',scope:s.scope,volumes:s.volumes || []});
    if (retained && storageProvisionDigest(declaration(previous)) !== storageProvisionDigest(declaration(candidate)))
      throw new Error('storage_retained_infra_mutation_refused: 已分配或待确认的存储声明不可通过普通配置修改');
    Object.assign(this.state.infraServices[idx], updates);
  }

  /** Retain all original service metadata when first allocation exists or is uncertain.
   * Stop is still available. Deletion is not a recovery/reallocation operation.
   */
  assertInfraRemovalAllowed(id: string, projectId?: string): void {
    const retained = (pid: string) => {
      const key = JSON.stringify([pid, id]);
      return this.storageProvisionDrafts.has(key) || Boolean(this.state.storageProvisionPublications?.[key])
        || this.getStorageBirthsForService(pid, id).length > 0
        || this.getInfraServiceForProjectAndId(pid,id)?.volumes?.some(v=>v.storage !== undefined);
    };
    const projects = projectId ? [projectId] : [...new Set([
      ...this.state.infraServices.filter(s => s.id === id).map(s => s.projectId || 'default'),
      ...Object.values(this.state.storageBirths || {}).filter(r => r.binding.scope === 'project-shared' && r.binding.serviceId === id).map(r => r.binding.projectId),
      ...[...this.storageProvisionDrafts.values(), ...Object.values(this.state.storageProvisionPublications || {})]
        .filter(r => r.service.id === id).map(r => r.service.projectId || 'default'),
    ])];
    if (projects.some(retained)) throw new Error('storage_retained_service_delete_refused: 已分配或待确认的存储保留完整配置，请改用停止');
  }

  assertProjectStorageRemovalAllowed(projectId: string): void {
    const hasStorage = (p: Partial<BuildProfile>) => p.cacheMounts?.some(m=>m.storage !== undefined);
    const retained = activeImports(this.state.storageInstanceId).some(({owner}) => owner.projectId === projectId)
      || this.state.infraServices.some(s=>(s.projectId || 'default')===projectId && s.volumes?.some(v=>v.storage !== undefined))
      || this.state.buildProfiles?.some(p=>(p.projectId || 'default')===projectId && hasStorage(p))
      || Object.values(this.state.branches || {}).some(b=>(b.projectId || 'default')===projectId
        && [...Object.values(b.profileOverrides || {}),...(b.extraProfiles || [])].some(p=>hasStorage(p as Partial<BuildProfile>)))
      || Object.values(this.state.storageBirths || {}).some(r => r.binding.projectId === projectId)
      || [...this.storageProvisionDrafts.values(), ...Object.values(this.state.storageProvisionPublications || {})]
        .some(r => (r.service.projectId || 'default') === projectId)
      || [...this.profileStorageDrafts.values()].some(r => r.target.projectId === projectId)
      || Object.values(this.state.profileStoragePublications || {}).some(r => r.binding.target.projectId === projectId)
      || Object.values(this.state.profileStorageBindings || {}).some(r => r.target.projectId === projectId);
    if (retained) throw new Error('storage_retained_service_delete_refused: 项目含已分配或待确认的存储，请改用停止');
  }

  removeInfraService(id: string, projectId?: string): void {
    this.assertInfraRemovalAllowed(id, projectId);
    if (projectId) {
      this.state.infraServices = this.state.infraServices.filter(
        s => !(s.id === id && (s.projectId || 'default') === projectId),
      );
    } else {
      this.state.infraServices = this.state.infraServices.filter(s => s.id !== id);
    }
  }

  // ── Mirror acceleration ──

  isMirrorEnabled(): boolean {
    return this.state.mirrorEnabled === true;
  }

  setMirrorEnabled(enabled: boolean): void {
    this.state.mirrorEnabled = enabled;
  }

  /**
   * Get mirror env vars to inject into Node.js containers.
   * Accelerates: corepack download, pnpm/npm/yarn install.
   */
  getMirrorEnvVars(): Record<string, string> {
    if (!this.state.mirrorEnabled) return {};
    return {
      // npm/pnpm/yarn registry mirror
      NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com',
      // Corepack uses this to download package manager tarballs
      COREPACK_NPM_REGISTRY: 'https://registry.npmmirror.com',
      // Yarn specific
      YARN_NPM_REGISTRY_SERVER: 'https://registry.npmmirror.com',
    };
  }

  // ── Tab title override ──

  isTabTitleEnabled(): boolean {
    return this.state.tabTitleEnabled !== false;
  }

  setTabTitleEnabled(enabled: boolean): void {
    this.state.tabTitleEnabled = enabled;
  }

  // ── Human SSO provider ──

  getSsoConfig(): import('../types.js').CdsSsoConfig | null {
    const stored = this.state.ssoConfig;
    if (!stored) return null;
    let clientSecret = '';
    if (stored.clientSecret) {
      try {
        clientSecret = unsealToken(stored.clientSecret);
      } catch {
        clientSecret = '';
      }
    }
    return { ...stored, clientSecret };
  }

  setSsoConfig(config: import('../types.js').CdsSsoConfig): void {
    const existing = this.state.ssoConfig;
    const incomingSecret = typeof config.clientSecret === 'string' ? config.clientSecret.trim() : '';
    this.state.ssoConfig = {
      ...config,
      clientSecret: incomingSecret
        ? sealToken(incomingSecret)
        : existing?.clientSecret,
    };
    this.save(HINT_GLOBAL);
  }

  // ── Preview mode ──

  getPreviewMode(): 'simple' | 'port' | 'multi' {
    return this.state.previewMode || 'multi';
  }

  setPreviewMode(mode: 'simple' | 'port' | 'multi'): void {
    this.state.previewMode = mode;
  }

  /**
   * 写入项目级 preview 模式。
   *
   * 同 setProjectDefaultBranch 修复（Bugbot Medium）：不再无条件覆盖
   * state.previewMode 全局值，避免多项目下 last-writer-wins 干扰。
   * 只在 state 字段还为 undefined 时填一次起步值。
   */
  setProjectPreviewMode(projectId: string, mode: 'simple' | 'port' | 'multi'): void {
    const project = this.getProject(projectId);
    if (project) {
      project.previewMode = mode;
      project.updatedAt = new Date().toISOString();
    }
    if (this.state.previewMode == null) {
      this.state.previewMode = mode;
    }
  }

  /**
   * 写入项目的 Agent 角色声明。项目不存在时返回 false，调用方据此回 404。
   *
   * 整条记录覆盖写：角色声明是一次性快照，不做字段级合并——半新半旧的
   * 组合（新角色配旧技能列表）比整体过期更难排查。
   */
  setProjectAgentProfile(
    projectId: string,
    profile: import('../types.js').ProjectAgentProfile,
  ): boolean {
    const project = this.getProject(projectId);
    if (!project) return false;
    project.agentProfile = profile;
    project.updatedAt = new Date().toISOString();
    return true;
  }

  /** 读取项目的分支自定义分组；从未配置过返回空列表（updatedAt 为 null）。 */
  getProjectBranchGroups(projectId: string): import('../types.js').BranchGroupsSettings | null {
    const project = this.getProject(projectId);
    if (!project) return null;
    return project.branchGroups ?? { groups: [], updatedAt: null, updatedBy: null };
  }

  /** 整体替换项目的分支分组（调用方负责先经 normalizeBranchGroups 校验）。 */
  setProjectBranchGroups(
    projectId: string,
    settings: import('../types.js').BranchGroupsSettings,
  ): boolean {
    const project = this.getProject(projectId);
    if (!project) return false;
    project.branchGroups = settings;
    project.updatedAt = new Date().toISOString();
    return true;
  }

  /** 读取项目的 Agent 角色声明；从未声明过返回 null。 */
  getProjectAgentProfile(projectId: string): import('../types.js').ProjectAgentProfile | null {
    return this.getProject(projectId)?.agentProfile ?? null;
  }

  // ── GitHub PR preview comment template ──
  //
  // The settings panel edits this; postOrUpdatePrComment reads it.
  // Returning `null` when absent (instead of a materialised default)
  // lets callers distinguish "user never saved" from "user saved an
  // empty body" and pick the default template accordingly.

  getCommentTemplate(): import('../types.js').CommentTemplateSettings | null {
    return this.state.commentTemplate ?? null;
  }

  setCommentTemplate(settings: import('../types.js').CommentTemplateSettings): void {
    this.state.commentTemplate = settings;
  }

  /**
   * 写入项目级评论模板。
   *
   * 同 setProjectDefaultBranch 修复（Bugbot Medium）：不再无条件覆盖
   * state.commentTemplate 全局值。只在 state 字段为 undefined 时填一次。
   */
  setProjectCommentTemplate(
    projectId: string,
    settings: import('../types.js').CommentTemplateSettings
  ): void {
    const project = this.getProject(projectId);
    if (project) {
      project.commentTemplate = settings;
      project.updatedAt = new Date().toISOString();
    }
    if (this.state.commentTemplate == null) {
      this.state.commentTemplate = settings;
    }
  }

  // ── PR_C: 运营计数 + 活动日志 ──
  //
  // 设计：
  //  - incrementBranchStat 同时自增 branch.X 和 project.X，调用方只需指定
  //    branchId + 字段名，无需关心两层维度
  //  - appendActivityLog 写入 ring buffer，自动 trim 到 ACTIVITY_LOG_MAX
  //  - 调用方在自然事件入口（POST /deploy 完成、POST /pull、setColorMark
  //    切换、AI begin/end）调用，避免散落在 handler 内部
  //  - 不在这里 save() — 由调用方与原本的 save() 合并到同一次写入

  /** 单 project 的活动日志最大条数 — 超出时 FIFO 丢弃。 */
  static readonly ACTIVITY_LOG_MAX = 200;

  /**
   * 同时给 branch 和它所属 project 的 stats 字段 +1（或自定义 delta）。
   * Branch 不存在时静默 no-op（不应该发生，但调用方不应 crash）。
   * lastDeployAt / lastPullAt / lastAiOccupantAt 这类时间戳由调用方单独 set，本函数只管 count。
   */
  incrementBranchStat(
    branchId: string,
    key: 'deployCount' | 'pullCount' | 'stopCount' | 'aiOpCount' | 'debugCount',
    delta = 1,
  ): void {
    const branch = this.state.branches[branchId];
    if (!branch) return;
    branch[key] = (branch[key] ?? 0) + delta;
    const project = this.getProject(branch.projectId);
    if (project) {
      project[key] = (project[key] ?? 0) + delta;
      project.updatedAt = new Date().toISOString();
    }
  }

  /**
   * 给 branch 和它所属 project 同时 stamp 一个时间戳字段。
   * 用于 lastDeployAt / lastPullAt / lastAiOccupantAt。
   */
  stampBranchTimestamp(
    branchId: string,
    key: 'lastDeployAt' | 'lastPullAt' | 'lastAiOccupantAt',
    isoNow?: string,
  ): void {
    const branch = this.state.branches[branchId];
    if (!branch) return;
    const ts = isoNow || new Date().toISOString();
    branch[key] = ts;
    const project = this.getProject(branch.projectId);
    if (project) {
      project[key] = ts;
      project.updatedAt = ts;
    }
  }

  /**
   * 追加一条活动日志到对应 project 的 ring buffer。
   * `id` / `at` 调用方未传时自动生成。
   */
  appendActivityLog(
    projectId: string,
    entry: Partial<import('../types.js').ProjectActivityLog> &
      Pick<import('../types.js').ProjectActivityLog, 'type'>,
  ): void {
    if (!this.state.activityLogs) this.state.activityLogs = {};
    const list = this.state.activityLogs[projectId] || [];
    const at = entry.at || new Date().toISOString();
    const id = entry.id || `${projectId}:${at}:${list.length + 1}`;
    list.push({ ...entry, id, at } as import('../types.js').ProjectActivityLog);
    // Ring buffer trim
    while (list.length > StateService.ACTIVITY_LOG_MAX) list.shift();
    this.state.activityLogs[projectId] = list;
  }

  /**
   * 读取 project 活动日志，按时间倒序（最近的在前），可选 limit。
   */
  getActivityLogs(
    projectId: string,
    opts: { limit?: number; sinceIso?: string } = {},
  ): import('../types.js').ProjectActivityLog[] {
    const list = (this.state.activityLogs || {})[projectId] || [];
    let filtered = list;
    if (opts.sinceIso) {
      filtered = filtered.filter((e) => e.at >= opts.sinceIso!);
    }
    const desc = [...filtered].reverse();
    return opts.limit ? desc.slice(0, opts.limit) : desc;
  }

  /**
   * 系统级 self-update 流水(2026-05-04)。append-only ring buffer,cap 20 条。
   *
   * 调用方:`/api/self-update` / `/api/self-force-sync` 在关键节点(预检通过、
   * 中止)各调一次,不 await save() — 调用方可以 fire-and-forget,因为这条
   * record 哪怕没落盘进程也能正常工作,代价只是历史里少一条。
   *
   * 历史按时间倒序读,UI 展示最近 N 条(默认 10)。
   */
  static readonly SELF_UPDATE_HISTORY_MAX = 20;

  private observedDaemonReady = false;
  private incomingUpdate?: { record: SelfUpdateRecord; readyAt: string; expectedSha: string; handoffMs: number };

  /** 只认下一代主控的首次监听。先消费交接标记，避免 HEAD 不可读或回滚后被后续启动补认。 */
  recordDaemonReady(): void {
    if (this.observedDaemonReady) return;
    this.observedDaemonReady = true;
    const previous = this.state.daemonReadyAt;
    const readyAt = new Date().toISOString();
    this.state.daemonReadyAt = readyAt;
    const record = this.state.selfUpdateHistory?.at(-1);
    if (record?.timingVersion !== 2 || record.pendingReady !== true) return;
    delete record.pendingReady;
    this.save([...HINT_GLOBAL, ...HINT_SELF_UPDATE_HISTORY]);
    const ts = Date.parse(record.ts);
    const started = (globalThis as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT;
    const pidMs = Date.parse(started ?? '');
    const readyMs = Date.parse(readyAt);
    if (record.status !== 'success' || noRestart(record) || record.readyAt !== undefined
      || record.handoffMs !== undefined || record.totalElapsedMs !== undefined
      || !validElapsed(record.durationMs) || Date.parse(record.startedAt ?? '') + record.durationMs !== ts
      || !(pidMs > ts && pidMs <= readyMs && readyMs - ts <= SELF_UPDATE_READY_WINDOW_MS)
      || (previous !== undefined && !(Date.parse(previous) < ts))
      || typeof record.toSha !== 'string' || !/^[a-f\d]{7,40}$/i.test(record.toSha)) return;
    this.incomingUpdate = { record, readyAt, expectedSha: record.toSha, handoffMs: readyMs - ts };
  }

  /** 复用启动阶段异步 HEAD 对账，等 git 时发生的其他更新不能串到这次交接。 */
  confirmSelfUpdateReady(actualHeadSha: string): void {
    const pending = this.incomingUpdate;
    this.incomingUpdate = undefined;
    if (!pending) return;
    const { record, readyAt, expectedSha, handoffMs } = pending;
    if (this.state.selfUpdateHistory?.at(-1) !== record || this.state.daemonReadyAt !== readyAt
      || record.toSha !== expectedSha || record.status !== 'success' || record.totalElapsedMs !== undefined
      || Date.parse(record.ts) + handoffMs !== Date.parse(readyAt)
      || !validElapsed(record.durationMs) || Date.parse(record.startedAt ?? '') + record.durationMs !== Date.parse(record.ts)
      || !/^[a-f\d]{40}$/i.test(actualHeadSha) || !actualHeadSha.toLowerCase().startsWith(expectedSha.toLowerCase())) return;
    record.readyAt = readyAt;
    record.handoffMs = handoffMs;
    record.totalElapsedMs = record.durationMs + handoffMs;
    this.save(HINT_SELF_UPDATE_HISTORY);
  }

  /** Agent 请求历史（观测台持久层）：ring buffer 500 条，会话终态时落一条摘要 */
  static readonly AGENT_REQUEST_HISTORY_MAX = 500;

  recordAgentRequest(record: import('../types.js').AgentRequestRecord): void {
    const list = this.state.agentRequestHistory || [];
    const existing = list.findIndex((item) => item.sessionId === record.sessionId);
    if (existing >= 0) {
      list[existing] = record;
    } else {
      list.push(record);
    }
    while (list.length > StateService.AGENT_REQUEST_HISTORY_MAX) list.shift();
    this.state.agentRequestHistory = list;
    try {
      this.save(HINT_RUNTIME);
    } catch (err) {
      console.warn('[state] recordAgentRequest save failed:', (err as Error).message);
    }
  }

  listAgentRequests(): import('../types.js').AgentRequestRecord[] {
    return this.state.agentRequestHistory || [];
  }

  /** Agent session idempotency reservations and public recovery snapshots. */
  static readonly AGENT_SESSION_RESERVATIONS_MAX = 500;

  upsertAgentSessionReservation(record: import('../types.js').AgentSessionReservationRecord): void {
    const previous = this.state.agentSessionReservations;
    const reservations = { ...(previous || {}) };
    reservations[record.id] = record;
    const overflow = Object.values(reservations)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(StateService.AGENT_SESSION_RESERVATIONS_MAX);
    for (const stale of overflow) delete reservations[stale.id];
    this.state.agentSessionReservations = reservations;
    try {
      this.save(HINT_RUNTIME);
    } catch (error) {
      this.state.agentSessionReservations = previous;
      throw error;
    }
  }

  removeAgentSessionReservation(id: string): void {
    if (!this.state.agentSessionReservations?.[id]) return;
    const previous = this.state.agentSessionReservations;
    const reservations = { ...previous };
    delete reservations[id];
    this.state.agentSessionReservations = reservations;
    try {
      this.save(HINT_RUNTIME);
    } catch (error) {
      this.state.agentSessionReservations = previous;
      throw error;
    }
  }

  listAgentSessionReservations(): import('../types.js').AgentSessionReservationRecord[] {
    return Object.values(this.state.agentSessionReservations || {});
  }

  recordSelfUpdate(record: SelfUpdateRecord): void {
    this.appendSelfUpdate(record, false);
  }

  private appendSelfUpdate(record: SelfUpdateRecord, provisional: boolean): void {
    // 2026-05-07 用户反馈"以前的更新日志去哪了":在写历史前,把当前 active 的
    // logTail 转储到 record.steps,历史抽屉就能展开看完整步骤序列。
    // 调用方传了自己的 steps 时不覆盖(留兜底);否则从 active 抓。
    const active = this.repoRoot ? readActiveUpdate(this.repoRoot) : this.activeSelfUpdateMem;
    let stepsForRecord = record.steps;
    if (!stepsForRecord) {
      if (active && Array.isArray(active.logTail) && active.logTail.length > 0) {
        stepsForRecord = active.logTail;
      }
    }
    const context = getAgentOperationContext();
    const list = this.state.selfUpdateHistory || [];
    const entry: SelfUpdateRecord = {
      ...record,
      // active-update.json belongs to the original operation and survives the
      // daemon restart. Prefer it over any unrelated request context that may
      // happen to be active when the new process finalizes the history row.
      requestId: record.requestId ?? active?.requestId ?? context?.requestId,
      operationId: record.operationId ?? active?.operationId ?? context?.operationId,
      agentIdentity: record.agentIdentity ?? active?.agentIdentity ?? context?.identity,
      steps: stepsForRecord,
      timingVersion: 2,
    };
    // 只信任这次调用的前段时长，不从可能属于其他请求的 active 或历史记录借时间。
    delete entry.startedAt;
    delete entry.pendingReady;
    delete entry.readyAt;
    delete entry.handoffMs;
    delete entry.totalElapsedMs;
    const ts = Date.parse(entry.ts);
    if (!validElapsed(entry.durationMs)) delete entry.durationMs;
    else if (Number.isFinite(ts) && entry.durationMs <= ts) {
      entry.startedAt = new Date(ts - entry.durationMs).toISOString();
      if (entry.status !== 'success' || noRestart(entry)) entry.totalElapsedMs = entry.durationMs;
      else if (provisional && entry.updateMode) entry.pendingReady = true;
    }
    list.push(entry);
    while (list.length > StateService.SELF_UPDATE_HISTORY_MAX) list.shift();
    this.state.selfUpdateHistory = list;
    // 只保存更新历史。重启前的 flush 仍等它真实落盘，Mongo split 无需为一条记录重做全量快照。
    try {
      this.save(HINT_SELF_UPDATE_HISTORY);
    } catch (err) {
      // 写盘失败不影响 self-update 主链路 — 顶多丢这条历史,记错误日志即可。
      console.warn('[state] recordSelfUpdate save failed:', (err as Error).message);
    }
    // 记录进 history 等同于"流程结束",清掉 in-progress 标记。
    // 复用 clearSelfUpdateActive — 它会按 repoRoot 选磁盘 / 内存路径。
    this.clearSelfUpdateActive();
  }

  /** 仅撤回本次未交接成功；历史环已满时也恢复被临时挤出的原记录。 */
  recordProvisionalSelfUpdateSuccess(record: SelfUpdateRecord): () => void {
    if (record.status !== 'success') throw new Error('CDS 临时成功记录状态无效。');
    const originals = [...(this.state.selfUpdateHistory || [])];
    this.appendSelfUpdate(record, true);
    const pending = this.state.selfUpdateHistory?.at(-1);
    let undone = false;
    return () => {
      const list = this.state.selfUpdateHistory || [];
      const index = pending ? list.indexOf(pending) : -1;
      if (undone || !pending || originals.includes(pending) || index < 0) return;
      undone = true;
      list.splice(index, 1);
      this.state.selfUpdateHistory = [...originals.filter(row => !list.includes(row)), ...list]
        .slice(-StateService.SELF_UPDATE_HISTORY_MAX);
      this.save(HINT_SELF_UPDATE_HISTORY);
    };
  }

  getSelfUpdateHistory(
    limit = 10,
    opts: { includeSteps?: boolean } = {},
  ): import('../types.js').SelfUpdateRecord[] {
    const list = this.state.selfUpdateHistory || [];
    // 倒序(最近在前)
    const desc = [...list].reverse();
    const sliced = desc.slice(0, limit);
    // 默认 includeSteps=false 来缩小 /api/self-status payload(每条 record 的
    // steps 可能 50 行,N 条 record 滚雪球到 10-80KB)。需要 steps 时调用方
    // 通过 includeSteps:true 显式声明,例如 /api/self-update-history。
    if (opts.includeSteps) return sliced;
    return sliced.map((rec) => {
      const stripped = { ...rec };
      // 把 steps 替换成 stepsCount(轻量提示前端"有完整日志可拉")。
      const stepsCount = Array.isArray(rec.steps) ? rec.steps.length : 0;
      delete (stripped as Record<string, unknown>).steps;
      if (stepsCount > 0) {
        (stripped as Record<string, unknown>).stepsCount = stepsCount;
      }
      return stripped;
    });
  }

  // ── 2026-06-20 部署耗时样本台账 ── 分支构建中卡片展示"已耗时 + 历史
  //   中位预计耗时"，区分发布版/热加载。每 (projectId, mode) 一个桶，保留
  //   最近 N 条毫秒耗时；只在部署成功时追加。OperationLog 不能用作历史
  //   （per-branch 10 条上限 + build/run 混合 + 删分支即丢），故另立此台账。

  /**
   * 每个桶最多保留的样本数 / 估算窗口。
   *
   * 值本身在 duration-samples.ts（分支部署与生产发布两份台账共用同一口径），
   * 这里只做转发别名——存量调用方与单测按 StateService.XXX 读，改名会白白制造
   * 一次跨文件重命名。
   */
  static readonly DEPLOY_DURATION_SAMPLES_MAX = DURATION_SAMPLES_MAX;

  static readonly DEPLOY_DURATION_ESTIMATE_WINDOW = DURATION_ESTIMATE_WINDOW;

  private deployDurationBucketKey(projectId: string, mode: import('../types.js').DeployDurationMode): string {
    return `${projectId || 'default'}::${mode}`;
  }

  /**
   * 记录一次成功部署的耗时样本（毫秒，从 deploy 开始到 ready）。
   *   - 仅追加合法值（>0 且不离谱）；非法值静默忽略，不污染中位。
   *   - 按 (projectId, mode) 分桶，ring buffer 上限 DEPLOY_DURATION_SAMPLES_MAX。
   *   - 落盘失败不致命（顶多丢这条样本）。
   *
   * @param maxReasonableMs 上界保护（调用方传 buildTimeout*2，缺省 30 分钟）。
   */
  recordDeployDuration(
    projectId: string,
    mode: import('../types.js').DeployDurationMode,
    ms: number,
    maxReasonableMs = 30 * 60 * 1000,
  ): void {
    const store = this.state.deployDurationSamples || { buckets: {} };
    if (!store.buckets) store.buckets = {};
    const key = this.deployDurationBucketKey(projectId, mode);
    const next = appendDurationSample(store.buckets[key], ms, {
      max: StateService.DEPLOY_DURATION_SAMPLES_MAX,
      maxReasonableMs,
    });
    if (!next) return;
    store.buckets[key] = next;
    this.state.deployDurationSamples = store;
    try {
      this.save(HINT_RUNTIME);
    } catch (err) {
      console.warn('[state] recordDeployDuration save failed:', (err as Error).message);
    }
  }

  /**
   * 返回某 (project, mode) 桶的历史中位预计耗时（p50，毫秒）+ 参与样本数。
   * 只取最近 DEPLOY_DURATION_ESTIMATE_WINDOW 条计算，与 UI 文案"近 N 次"一致。
   * 无样本时 medianMs=null —— 调用方据此决定是否展示预计值（不编造）。
   */
  getDeployEstimate(
    projectId: string,
    mode: import('../types.js').DeployDurationMode,
  ): import('../types.js').DeployDurationEstimate {
    const key = this.deployDurationBucketKey(projectId, mode);
    return computeDurationEstimate(
      this.state.deployDurationSamples?.buckets?.[key],
      StateService.DEPLOY_DURATION_ESTIMATE_WINDOW,
    );
  }

  /** 一次拿齐两种模式的预计耗时，供 BranchSummary 下发到分支卡片。 */
  getBranchDeployEstimate(projectId: string): import('../types.js').BranchDeployEstimate {
    const release = this.getDeployEstimate(projectId, 'release');
    const source = this.getDeployEstimate(projectId, 'source');
    return {
      releaseMedianMs: release.medianMs,
      releaseSamples: release.sampleCount,
      sourceMedianMs: source.medianMs,
      sourceSamples: source.sampleCount,
    };
  }

  // ── 2026-07-28 生产发布耗时样本台账 ── 发布中心在发布进行中只显示「已耗时」，
  //   用户不知道还要等多久（发布是往生产机器 SSH 跑脚本，动辄好几分钟，比分支
  //   构建更需要一个预计）。与上面那份分支部署台账**物理分开**：那边的
  //   mode='release' 指分支容器跑编译产物，语义完全不同，合桶会互相污染
  //   （事故值：极速版构建中位 42s vs 生产发布中位 8 分钟量级）。

  /** 桶键用 targetId：同项目不同站点可能在不同机器跑不同脚本，合桶中位没有判别力。 */
  private releaseDurationBucketKey(targetId: string): string {
    return targetId || 'unknown';
  }

  /**
   * 记录一次成功生产发布的耗时样本（毫秒，run.startedAt → finishedAt）。
   *
   * 口径由调用方把关（只有非回滚的 success 才该进来）；本方法只管合法性与落盘。
   * 落盘失败不致命——顶多丢这条样本，绝不能反过来影响发布本身的终态。
   */
  recordReleaseDuration(targetId: string, ms: number, maxReasonableMs: number): void {
    const store = this.state.releaseDurationSamples || { buckets: {} };
    if (!store.buckets) store.buckets = {};
    const key = this.releaseDurationBucketKey(targetId);
    const next = appendDurationSample(store.buckets[key], ms, {
      max: StateService.DEPLOY_DURATION_SAMPLES_MAX,
      maxReasonableMs,
    });
    if (!next) return;
    store.buckets[key] = next;
    this.state.releaseDurationSamples = store;
    try {
      this.save(HINT_RUNTIME);
    } catch (err) {
      console.warn('[state] recordReleaseDuration save failed:', (err as Error).message);
    }
  }

  /**
   * 某发布目标的历史中位发布耗时（p50，毫秒）+ 参与样本数。
   * 无样本时 medianMs=null —— 发布中心据此显示「正在积累历史耗时数据」，不编造。
   */
  getReleaseEstimate(targetId: string): import('../types.js').DeployDurationEstimate {
    const key = this.releaseDurationBucketKey(targetId);
    return computeDurationEstimate(
      this.state.releaseDurationSamples?.buckets?.[key],
      StateService.DEPLOY_DURATION_ESTIMATE_WINDOW,
    );
  }

  // ── 2026-05-07 GitHub webhook 投递日志(ring buffer 200)── 用户反馈
  // "需要看到每次 hook 详情"。github-webhook.ts 路由处理完毕后(无论成功/失败)
  // 调 recordGithubWebhookDelivery 写入。前端 CDS 系统设置 → GitHub Webhook
  // 日志 tab 列表展示。

  /**
   * 2026-05-14: 历史上限从 200 调到 1000。
   * 2026-06-27: 改为「按分支保留」策略（webhook-delivery-retention.ts SSOT）。
   * 旧的纯全局上限在多项目实例上有致命缺陷：某个忙分支几分钟就用自己的 push/CI
   * 事件把全局 buffer 灌满，把安静分支（如 main）的 push 历史整段挤光 → 用户看到
   * 「main webhook 只有 1 条」。更糟的是 mongo-split 持久化层仍按 200 截断，把
   * 2026-05-14 那次 200→1000 的修复悄悄回退了。现在写入与所有持久化层统一调
   * pruneWebhookDeliveries：每个分支最近 N 条永不被其它分支挤掉，全局上限只兜总量。
   * WEBHOOK_DELIVERY_HISTORY_MAX 保留为读接口的 limit 上限（= 全局上限）。
   */
  static readonly WEBHOOK_DELIVERY_HISTORY_MAX = WEBHOOK_DELIVERY_GLOBAL_MAX;

  recordGithubWebhookDelivery(delivery: import('../types.js').GithubWebhookDelivery): void {
    const list = this.state.githubWebhookDeliveries || [];
    list.push(delivery);
    this.state.githubWebhookDeliveries = pruneWebhookDeliveries(list);
    try {
      this.save([{ kind: 'webhookDeliveries', id: delivery.id }]);
    } catch (err) {
      // 写盘失败不影响 webhook 主链路 - 顶多丢这条日志
      console.warn('[state] recordGithubWebhookDelivery save failed:', (err as Error).message);
    }
  }

  /**
   * 2026-05-14: 新增 `offset` 支持翻页。limit 默认 50，最大等于 buffer 上限。
   * 倒序（最新在前），offset 跳过 N 条最新条目读后面的。
   */
  getGithubWebhookDeliveries(limit = 50, offset = 0): import('../types.js').GithubWebhookDelivery[] {
    const list = this.state.githubWebhookDeliveries || [];
    const cappedLimit = Math.max(1, Math.min(limit, StateService.WEBHOOK_DELIVERY_HISTORY_MAX));
    const cappedOffset = Math.max(0, offset);
    return [...list].reverse().slice(cappedOffset, cappedOffset + cappedLimit);
  }

  /**
   * 通知通道凭据。**读出来是全的**（内部用，要拿去签名），
   * 对外回显由路由负责打码——私钥永远不出 API。
   */
  getAlarmNotify(): import('../types.js').AlarmNotifyConfig | undefined {
    const c = this.state.alarmNotify;
    if (!c) return undefined;
    const privateKey = unsealToken(c.privateKey);
    // 四项缺任何一项都算没配：半套凭据只会在真出事那天以 401 的形式暴露。
    const ok = [c.endpoint, c.keyId, c.username, privateKey].every((v) => (v || '').trim());
    if (!ok) throw new Error('已保存的 MAP 签名配置不完整');
    return { ...c, privateKey };
  }

  setAlarmNotify(next: import('../types.js').AlarmNotifyConfig | null): void {
    if (next === null) delete this.state.alarmNotify;
    else {
      const privateKey = sealToken(next.privateKey);
      if (!isSealedSecret(privateKey)) throw new Error('请先启用 CDS 密封存储，再保存 MAP 私钥');
      this.state.alarmNotify = { ...next, privateKey };
    }
    this.save();
  }

  /**
   * 通知通道表。
   *
   * 读接口返回的是**存着的原样**（含密钥），只给服务端用；路由层负责脱敏后才出网
   * ——私钥、Bark key、自定义请求头的值一律不回给前端，那些是写了就不再读的东西。
   */
  getAlarmIdentity(): import('./alarm-identity.js').AlarmIdentitySettings | undefined {
    return this.state.alarmIdentity ? structuredClone(this.state.alarmIdentity) : undefined;
  }
  setAlarmIdentity(identity: import('./alarm-identity.js').AlarmIdentitySettings): void {
    this.state.alarmIdentity = structuredClone(identity);
    this.save(HINT_GLOBAL);
  }
  listAlarmChannels(): import('./alarm-route.js').AlarmChannelConfig[] {
    return [...(this.state.alarmChannels ?? [])];
  }

  upsertAlarmChannel(next: import('./alarm-route.js').AlarmChannelConfig): void {
    const list = this.state.alarmChannels ?? [];
    const at = list.findIndex((c) => c.id === next.id);
    if (at >= 0) list[at] = next;
    else list.push(next);
    this.state.alarmChannels = list;
    this.save(HINT_GLOBAL);
  }

  removeAlarmChannel(id: string): boolean {
    const list = this.state.alarmChannels ?? [];
    const next = list.filter((c) => c.id !== id);
    if (next.length === list.length) return false;
    this.state.alarmChannels = next;
    const settings = this.state.monitorNotifications;
    if (settings?.defaultChannelIds) settings.defaultChannelIds = settings.defaultChannelIds.filter(channelId => channelId !== id);
    if (settings?.overrides) {
      for (const [targetId, channelIds] of Object.entries(settings.overrides)) {
        // Keep empty overrides explicit: removing their keys would subscribe
        // these services to the default channels instead of leaving them off.
        settings.overrides[targetId] = channelIds.filter(channelId => channelId !== id);
      }
    }
    this.save(HINT_GLOBAL);
    return true;
  }

  getGithubAppWhitelist(): import('../types.js').GithubAppWhitelistSettings {
    return getGithubAppWhitelistSettings(this.state.githubAppWhitelist);
  }

  setGithubAppWhitelistOwners(owners: string[]): import('../types.js').GithubAppWhitelistSettings {
    const next = { allowedOwners: normalizeGitHubOwnerList(owners) };
    this.state.githubAppWhitelist = next;
    this.save();
    return next;
  }

  // ── 2026-05-07 重构(用户反馈"七八轮还是卡、慢、无状态"):
  // 之前 activeSelfUpdate 是 in-memory 字段,进程 process.exit + spawn 新进程
  // 时直接消失,造成"actor unknown / 卡 web-build 2m / 不可达"四件套幻觉。
  // 现改成磁盘文件 .cds/active-update.json 作 SSOT(active-update-store.ts)。
  // 字段含 pid + lastTickAt + logTail + interrupted,前端能看到具体卡在哪、
  // 是否失联。新主进程启动时 reconcileStaleOnStartup 扫 stale → 标 interrupted。
  // repoRoot 缺失(测试场景)→ 降级为 in-memory 兜底,不抛错。
  // ──
  private activeSelfUpdateMem: import('../types.js').ActiveSelfUpdate | null = null;

  markSelfUpdateActive(rec: import('../types.js').ActiveSelfUpdate): void {
    const context = getAgentOperationContext();
    const enriched: import('../types.js').ActiveSelfUpdate = {
      ...rec,
      requestId: rec.requestId ?? context?.requestId,
      operationId: rec.operationId ?? context?.operationId,
      agentIdentity: rec.agentIdentity ?? context?.identity,
      pid: rec.pid ?? process.pid,
      lastTickAt: rec.lastTickAt ?? new Date().toISOString(),
      logTail: rec.logTail ?? [],
      interrupted: false,
    };
    if (this.repoRoot) {
      writeActiveUpdate(this.repoRoot, enriched);
    } else {
      this.activeSelfUpdateMem = enriched;
    }
  }

  /** 更新当前 step + 顺手写一条 logTail。send() 每次切阶段调一次。
   *  没有活动更新时静默 noop(可能被 stale clear 调过)。 */
  updateSelfUpdateStep(step: string, opts?: { level?: 'info' | 'warning' | 'error'; logText?: string }): void {
    if (this.repoRoot) {
      const cur = readActiveUpdate(this.repoRoot);
      if (!cur) return;
      writeActiveUpdate(this.repoRoot, { ...cur, step, lastTickAt: new Date().toISOString() });
      if (opts?.logText) {
        appendActiveUpdateLogLine(this.repoRoot, {
          step,
          level: opts.level || 'info',
          text: opts.logText,
        });
      }
    } else if (this.activeSelfUpdateMem) {
      this.activeSelfUpdateMem = {
        ...this.activeSelfUpdateMem,
        step,
        lastTickAt: new Date().toISOString(),
      };
    }
  }

  /** 仅追加日志行(不切换 step)。web-build-tick / vite stderr 等等。 */
  appendSelfUpdateLog(level: 'info' | 'warning' | 'error', text: string): void {
    if (this.repoRoot) {
      appendActiveUpdateLogLine(this.repoRoot, { level, text });
    }
    // in-memory 模式下不维护 logTail(测试用,够用就行)
  }

  /** 仅刷新 lastTickAt(心跳),长操作(vite build)每 5s 调一次。 */
  tickSelfUpdate(): void {
    if (this.repoRoot) tickActiveUpdateHeartbeat(this.repoRoot);
  }

  // ── Bugbot 31da8d97 (HIGH):top-level finally 兜底清 marker。
  // recordSelfUpdate 已经在 success/aborted 时自动清,但若有未处理异常
  // 直接逃出 try/catch(e.g. recordFailure 自身抛错、send() 失败),
  // marker 会永远卡住,所有 tab 看到"自更新进行中"幽灵态。
  // 调用方在路由顶层 try { ... } finally { clearSelfUpdateActive() } 兜底,
  // 与 markSelfUpdateActive 的 idempotent 清空语义一致。
  clearSelfUpdateActive(): void {
    if (this.repoRoot) {
      clearActiveUpdate(this.repoRoot);
    } else {
      this.activeSelfUpdateMem = null;
    }
  }

  getActiveSelfUpdate(): import('../types.js').ActiveSelfUpdate | null {
    if (this.repoRoot) return readActiveUpdate(this.repoRoot);
    return this.activeSelfUpdateMem;
  }

  // ── P5: per-project getters (project value > legacy state value) ──
  //
  // 这 4 个 helper 是 state→project 迁移的统一入口。约定：
  //   1. 调用方传 projectId（来源：branch.projectId / route.params.id /
  //      host→project 反查 / settings UI 的 currentProject.id）
  //   2. 项目上有显式值 → 用项目值
  //   3. 项目上没值 → 兜底到旧的 state-level 值（升级期间）
  //   4. 都没有 → 类型对应的语义默认值
  // 等 PR_A.5 的迁移脚本把 state→project 抄完，再让旧字段彻底退役。

  /** 项目级 default branch；fallback 到 state.defaultBranch；都无则 null。 */
  getDefaultBranchFor(projectId?: string | null): string | null {
    if (projectId) {
      const p = this.getProject(projectId);
      if (p && Object.prototype.hasOwnProperty.call(p, 'defaultBranch')) {
        return p.defaultBranch ?? null;
      }
    }
    return this.state.defaultBranch ?? null;
  }

  /** 墓碑台账容量上限：超过即按 removedAt 淘汰最旧（防止无限增长）。 */
  private static readonly REMOVED_BRANCHES_CAP = 200;

  /**
   * 记录一条分支墓碑（PR 合并/关闭后分支被删时调用）。以 previewSlug 为主键，
   * 同 slug 重复写入按最新覆盖；超出容量上限时淘汰最旧的若干条。
   *
   * 一个例外（merged 粘性）：合并一个 PR 会先后投递两条 webhook —— `pull_request.closed`
   * （reason='merged'）与随后 GitHub 自动删分支的 `delete`（reason='abandoned'）。两条
   * 都会落墓碑，且投递顺序不保证。若已有 'merged' 记录，后到的 'abandoned' 不得把它降级
   * （否则合并的分支会错显"已放弃"）；反向（先 abandoned 后 merged）允许覆盖，merged 信息更全。
   */
  recordRemovedBranch(tombstone: BranchTombstone): void {
    if (!tombstone.previewSlug) return;
    const map = this.state.removedBranches ?? (this.state.removedBranches = {});
    const existing = map[tombstone.previewSlug];
    // 分支名/slug 复用：同一 previewSlug 可能跨越**多个分支生命周期**（旧 PR 合并 → 同名分支
    // 被新 PR 重新使用 → 新 PR 关闭/删除）。判定 incoming 是否属于与 existing **不同的、更晚的**
    // 生命周期：incoming 带了不同的 prNumber（铁证），或 incoming 比 existing 晚很多（raw delete
    // 复用兜底，合并后的自动删除是秒级，复用删除是小时级以上）。跨生命周期时既不保留 merged
    // 粘性、也不承袭旧 PR 元数据/身份（否则旧 merged 页 + 旧 PR 链接会盖住当前 abandoned 状态，Codex P2）。
    const existingAt = Date.parse(existing?.removedAt || '') || 0;
    const incomingAt = Date.parse(tombstone.removedAt || '') || 0;
    const differentPr = tombstone.prNumber != null && existing?.prNumber != null
      && tombstone.prNumber !== existing.prNumber;
    const farLater = existingAt > 0 && incomingAt > existingAt + 30 * 60 * 1000;
    const crossLifecycle = !!existing && (differentPr || farLater);
    if (existing?.reason === 'merged' && tombstone.reason === 'abandoned' && !crossLifecycle) {
      return; // merged 粘性：同一生命周期的合并后 raw delete 不降级（跨生命周期复用则放行覆盖）
    }
    // 保留更丰富的 PR 元数据：典型流程「关 PR（写带 prNumber/prUrl 的 abandoned 墓碑）→
    // GitHub 删分支（delete 事件再写一条 abandoned 墓碑，但不带任何 PR 字段）」会让后者
    // 覆盖前者、丢掉「查看 PR」按钮。incoming 缺某 PR 字段而 existing 有，则承袭（Codex P2）。
    // 跨生命周期（复用）时**不**承袭，避免旧 PR 元数据/身份污染新记录。
    const record: BranchTombstone = { ...tombstone };
    if (existing && !crossLifecycle) {
      if (record.prNumber == null && existing.prNumber != null) record.prNumber = existing.prNumber;
      if (!record.prUrl && existing.prUrl) record.prUrl = existing.prUrl;
      if (!record.baseRef && existing.baseRef) record.baseRef = existing.baseRef;
      if (!record.mergeCommitSha && existing.mergeCommitSha) record.mergeCommitSha = existing.mergeCommitSha;
      // 身份字段（branchId/aliases）合并：保留**已有** branchId 为主键（第一写入者通常来自
      // 真实 entry.id，比后到事件用 canonicalId 计算的更权威），把另一个不同的 id 收进
      // aliases，让 findRemovedBranchByIdentifier 按任一 id 都命中——避免后到的 canonicalId
      // 覆盖真实 entry.id 导致停止分支 gone 页查不到（Bugbot）。
      const aliasSet = new Set<string>([...(existing.aliases ?? []), ...(record.aliases ?? [])]);
      if (existing.branchId && record.branchId && existing.branchId !== record.branchId) {
        aliasSet.add(record.branchId);
      }
      if (existing.branchId) record.branchId = existing.branchId;
      if (aliasSet.size) record.aliases = Array.from(aliasSet);
    }
    map[tombstone.previewSlug] = record;
    const entries = Object.entries(map);
    if (entries.length > StateService.REMOVED_BRANCHES_CAP) {
      // removedAt 升序排列，删掉最旧的几条直到回到上限。
      entries.sort((a, b) => (a[1].removedAt || '').localeCompare(b[1].removedAt || ''));
      const overflow = entries.length - StateService.REMOVED_BRANCHES_CAP;
      for (let i = 0; i < overflow; i += 1) delete map[entries[i][0]];
    }
    // 写入和淘汰只修改全局文档中的 removedBranches，避免合并或删分支时复制全部部署记录。
    this.save(HINT_GLOBAL);
  }

  /**
   * 列出全部分支墓碑（验收主页「合并未验」用：reason='merged' 的墓碑就是主干合并记录，
   * 与报告的 prNumber / commitSha / branch 交叉即可算出哪些合并没有任何验收）。
   * 可按项目过滤；按 removedAt 倒序。
   */
  listRemovedBranches(projectId?: string | null): BranchTombstone[] {
    const map = this.state.removedBranches;
    if (!map) return [];
    const all = Object.values(map).filter((t) => !projectId || t.projectId === projectId);
    return all.sort((a, b) => (b.removedAt || '').localeCompare(a.removedAt || ''));
  }

  /** 按 previewSlug 查分支墓碑；无记录返回 undefined。 */
  getRemovedBranch(previewSlug: string): BranchTombstone | undefined {
    if (!previewSlug) return undefined;
    return this.state.removedBranches?.[previewSlug];
  }

  /**
   * gone 页用：按访问标识查墓碑。先按 previewSlug 主键（标准 v3 预览域），未命中再
   * 兜底扫 branchId / aliases（自定义子域别名访问时 proxy 返回的是分支 id 或别名 label，
   * 而非 computePreviewSlug 算出的 previewSlug，主键查不到）。
   */
  findRemovedBranchByIdentifier(identifier: string): BranchTombstone | undefined {
    if (!identifier) return undefined;
    const map = this.state.removedBranches;
    if (!map) return undefined;
    const direct = map[identifier];
    if (direct) return direct;
    const lower = identifier.toLowerCase();
    for (const t of Object.values(map)) {
      if (t.branchId && t.branchId === identifier) return t;
      if (t.aliases?.some((a) => a.toLowerCase() === lower)) return t;
    }
    return undefined;
  }

  /** 项目级 preview 模式；fallback state.previewMode；都无返回 'multi'。 */
  getPreviewModeFor(projectId?: string | null): 'simple' | 'port' | 'multi' {
    if (projectId) {
      const p = this.getProject(projectId);
      if (p?.previewMode) return p.previewMode;
    }
    return this.state.previewMode || 'multi';
  }

  /** 项目级评论模板；fallback state.commentTemplate；都无返回 null。 */
  getCommentTemplateFor(
    projectId?: string | null
  ): import('../types.js').CommentTemplateSettings | null {
    if (projectId) {
      const p = this.getProject(projectId);
      if (p?.commentTemplate !== undefined) return p.commentTemplate ?? null;
    }
    return this.state.commentTemplate ?? null;
  }


  // ── Executor management ──

  getExecutors(): Record<string, ExecutorNode> {
    return this.state.executors || {};
  }

  getExecutor(id: string): ExecutorNode | undefined {
    return this.state.executors?.[id];
  }

  setExecutor(node: ExecutorNode): void {
    if (!this.state.executors) this.state.executors = {};
    this.state.executors[node.id] = node;
  }

  removeExecutor(id: string): void {
    if (this.state.executors) {
      delete this.state.executors[id];
    }
  }

  // ── Data migrations ──

  getDataMigrations(): DataMigration[] {

    return this.state.dataMigrations || [];
  }

  getLegacyDataCases(projectId?: string) {
    return (this.state.legacyDataCases || []).filter(row => !projectId || row.projectId === projectId);
  }

  resourceRetirementJournal(instance: string, kind: 'backups' | 'tasks' | 'images') {
    const key = JSON.stringify([instance, kind]);
    return {
      read: () => structuredClone(this.state.resourceRetirementExecutions?.[key] || null),
      write: (value: unknown) => {
        this.state.resourceRetirementExecutions ??= {};
        this.state.resourceRetirementExecutions[key] = structuredClone(value);
        this.save(HINT_GLOBAL);
      },
    };
  }

  recordLegacyDataObservations(observations: Array<{ projectId: string; sourceIdentity: string; dataIdentity: string; marker: string; device: number; inode: number; birthtimeMs?: number }>, nowMs: number) {
    this.state.legacyDataCases ??= [];
    const date = new Date(nowMs).toISOString();
    for (const observation of observations) {
      const id = crypto.createHash('sha256').update(JSON.stringify([observation.sourceIdentity, observation.dataIdentity, observation.device, observation.inode, observation.birthtimeMs])).digest('hex').slice(0, 32);
      const existing = this.state.legacyDataCases.find(row => row.id === id);
      if (existing) existing.lastObservedAt = date;
      else this.state.legacyDataCases.push({ ...observation, id, firstObservedAt: date, lastObservedAt: date, status: 'needs-owner' });
    }
    if (observations.length) this.save(HINT_RUNTIME);
  }

  confirmLegacyDataCase(id: string, disposition: 'business-data' | 'ephemeral-test' | 'unknown', confirmedBy: string, note: string) {
    const row = this.state.legacyDataCases?.find(item => item.id === id);
    if (!row) throw new Error('数据对象不存在或身份已变化。');
    // Confirmation cannot authorize data removal or assert a backup/migration has happened.
    Object.assign(row, { disposition, confirmedBy, note, confirmedAt: new Date().toISOString(), status: disposition === 'ephemeral-test' ? 'backup-required' : 'protected' });
    this.save();return row;
  }

  getDataMigration(id: string): DataMigration | undefined {
    return (this.state.dataMigrations || []).find(m => m.id === id);
  }

  addDataMigration(migration: DataMigration): void {
    if (!this.state.dataMigrations) this.state.dataMigrations = [];
    this.state.dataMigrations.push(migration);
  }

  updateDataMigration(id: string, updates: Partial<DataMigration>): void {
    const list = this.state.dataMigrations || [];
    const idx = list.findIndex(m => m.id === id);
    if (idx === -1) throw new Error(`迁移任务 "${id}" 不存在`);
    Object.assign(list[idx], updates);
  }

  removeDataMigration(id: string): void {
    this.state.dataMigrations = (this.state.dataMigrations || []).filter(m => m.id !== id);
  }

  // ── Branch resource state ──

  resourcePolicyKey(projectId: string, branchId: string, resourceId: string): string {
    return `${projectId}:${branchId}:${resourceId}`;
  }

  getAllResourceExternalAccess(): ResourceExternalAccessPolicy[] {
    return Object.values(this.state.resourceExternalAccess || {});
  }

  getResourceExternalAccess(projectId: string, branchId: string, resourceId: string): ResourceExternalAccessPolicy | undefined {
    const key = this.resourcePolicyKey(projectId, branchId, resourceId);
    return (this.state.resourceExternalAccess || {})[key];
  }

  getResourceExternalAccessForBranch(projectId: string, branchId: string): ResourceExternalAccessPolicy[] {
    const prefix = `${projectId}:${branchId}:`;
    return Object.entries(this.state.resourceExternalAccess || {})
      .filter(([key]) => key.startsWith(prefix))
      .map(([, policy]) => policy);
  }

  /**
   * 启用中的外部访问代理容器名集合（供孤儿收割器判定，Codex P1）。
   * 只有 enabled 且未过期的策略才算「代理在正当运行」；access 被关/过期后
   * 若 docker rm 失败留下的代理容器不在此集合，收割器据此断掉公网暴露。
   *
   * 归属存活校验（Codex P1，2026-07-15）：`removeBranch()` / 项目删除只删
   * branch/project 记录，**不清 `resourceExternalAccess`**——删掉一个带 TCP
   * 外部访问代理的分支后，那条 enabled 策略会残留，把代理名一直留在本集合里，
   * 收割器就永远跳过这个**仍在公网暴露**的 resource-external-access 容器。
   * 因此策略只有在其归属 branch 仍存在于 state.branches 时，才算「正当运行」
   * 保护其代理；归属分支已消失的残留策略不再保护代理，交给收割器断掉公网暴露
   * （与收割器「对账收敛、不指望命令式级联做全对」同一哲学）。
   *
   * 只按 branch 存活判定即可覆盖项目删除：removeProject 会级联把该项目所有分支
   * 从 state.branches 删掉，其策略的 branchId 随之查不到。反过来不按 project 判定
   * 是刻意的——projectId='default' 的 legacy 分支未必有显式 Project 记录（fresh
   * install 不建空 default 项目），若加 project 存活校验会误伤这些活分支的代理。
   */
  getActiveExternalAccessProxyContainerNames(nowIso = new Date().toISOString()): Set<string> {
    const active = new Set<string>();
    for (const policy of Object.values(this.state.resourceExternalAccess || {})) {
      if (!policy.enabled || !policy.proxyContainerName) continue;
      if (policy.expiresAt && policy.expiresAt <= nowIso) continue;
      // 归属分支已被删除（记录不在 state.branches）→ 策略残留，不再保护其代理。
      if (policy.branchId && !this.state.branches[policy.branchId]) continue;
      active.add(policy.proxyContainerName);
    }
    return active;
  }

  upsertResourceExternalAccess(policy: Omit<ResourceExternalAccessPolicy, 'id' | 'createdAt' | 'updatedAt'>): ResourceExternalAccessPolicy {
    if (!this.state.resourceExternalAccess) this.state.resourceExternalAccess = {};
    const key = this.resourcePolicyKey(policy.projectId, policy.branchId, policy.resourceId);
    const existing = this.state.resourceExternalAccess[key];
    const now = new Date().toISOString();
    const next: ResourceExternalAccessPolicy = {
      ...existing,
      ...policy,
      id: existing?.id || key,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.state.resourceExternalAccess[key] = next;
    return next;
  }

  listResourceCloneTasks(filter: { projectId?: string; branchId?: string; resourceId?: string } = {}): ResourceCloneTask[] {
    return (this.state.resourceCloneTasks || []).filter((task) => {
      if (filter.projectId && task.projectId !== filter.projectId) return false;
      if (filter.branchId && task.branchId !== filter.branchId) return false;
      if (filter.resourceId && task.resourceId !== filter.resourceId) return false;
      return true;
    });
  }

  getResourceCloneTask(id: string): ResourceCloneTask | undefined {
    return (this.state.resourceCloneTasks || []).find((task) => task.id === id);
  }

  addResourceCloneTask(task: Omit<ResourceCloneTask, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): ResourceCloneTask {
    if (!this.state.resourceCloneTasks) this.state.resourceCloneTasks = [];
    const now = new Date().toISOString();
    const next: ResourceCloneTask = {
      ...task,
      id: task.id || crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    this.state.resourceCloneTasks.push(next);
    if (this.state.resourceCloneTasks.length > 200) {
      this.state.resourceCloneTasks = this.state.resourceCloneTasks.slice(-200);
    }
    return next;
  }

  updateResourceCloneTask(id: string, updates: Partial<ResourceCloneTask>): ResourceCloneTask {
    const list = this.state.resourceCloneTasks || [];
    const task = list.find((item) => item.id === id);
    if (!task) throw new Error(`资源克隆任务 "${id}" 不存在`);
    Object.assign(task, updates, { updatedAt: new Date().toISOString() });
    return task;
  }

  // ── Infrastructure maintenance jobs ──

  private isCredentialRotationTerminal(service: InfraService): boolean {
    const rotation = service.credentialRotation;
    if (!rotation) return true;
    return rotation.stage === 'verified_after_revoke'
      || (rotation.stage === 'failed' && rotation.rollback === 'completed');
  }

  canStartInfraMaintenance(projectId: string, serviceId: string): boolean {
    const service = this.getInfraServiceForProjectAndId(projectId, serviceId);
    return Boolean(service && this.isCredentialRotationTerminal(service));
  }

  hasActiveCredentialRotation(runtime?: 'mongodb' | 'redis'): boolean {
    return this.state.infraServices.some((service) => {
      if (this.isCredentialRotationTerminal(service)) return false;
      if (!runtime) return true;
      const label = `${service.id} ${service.basePresetId || ''} ${service.dockerImage}`.toLowerCase();
      return runtime === 'mongodb' ? label.includes('mongo') : label.includes('redis');
    });
  }

  /**
   * 把短作业意图先耐久落盘再允许它接触数据库。轮换一旦写入非终态记录，新作业即被拒绝，
   * 与撤销前的 active-job 枚举合起来封住「刚检查完又启动新备份」的竞态窗口。
   */
  async beginInfraMaintenanceJob(input: {
    projectId: string;
    serviceId: string;
    runtime: InfraMaintenanceJob['runtime'];
    kind: InfraMaintenanceJobKind;
  }): Promise<InfraMaintenanceJob> {
    const service = this.getInfraServiceForProjectAndId(input.projectId, input.serviceId);
    if (!service) throw new Error('infra_maintenance.service_not_found');
    if (!this.isCredentialRotationTerminal(service)) {
      throw new Error('infra_maintenance.credential_rotation_in_progress');
    }
    if (!this.state.infraMaintenanceJobs) this.state.infraMaintenanceJobs = [];
    const job: InfraMaintenanceJob = {
      id: `imj_${crypto.randomBytes(12).toString('hex')}`,
      projectId: input.projectId,
      serviceId: input.serviceId,
      runtime: input.runtime,
      kind: input.kind,
      status: 'active',
      startedAt: new Date().toISOString(),
      ownerGeneration: INFRA_MAINTENANCE_OWNER_GENERATION,
    };
    this.state.infraMaintenanceJobs.push(job);
    this.state.infraMaintenanceJobs = [
      ...this.state.infraMaintenanceJobs.filter((item) => item.status === 'active'),
      ...this.state.infraMaintenanceJobs.filter((item) => item.status !== 'active').slice(-200),
    ];
    try {
      this.save(HINT_GLOBAL);
      await this.flush();
    } catch (error) {
      // 落盘失败时必须把这次预约摘掉再抛。它盖的是**当前**代次，而收割器只收上一代的
      // 遗留（那是有意的：本代的 job 可能正在跑）。留着它，调用方又拿不到 handle 去
      // finish，于是这个服务的凭据轮换到进程重启为止都进不来——一次写盘抖动换来一道
      // 永久闸门。摘除本身也尽力落盘，但真正挡路的是内存态，闸读的就是它。
      this.state.infraMaintenanceJobs = (this.state.infraMaintenanceJobs || [])
        .filter((item) => item.id !== job.id);
      try {
        this.save(HINT_GLOBAL);
        await this.flush();
      } catch {
        // 已经在失败路径上，落盘再失败也不改变结论：内存里那条已经摘掉了。
      }
      throw error;
    }
    return { ...job };
  }

  async finishInfraMaintenanceJob(id: string, status: 'completed' | 'failed'): Promise<void> {
    const job = (this.state.infraMaintenanceJobs || []).find((item) => item.id === id);
    if (!job || job.status !== 'active') return;
    job.status = status;
    job.finishedAt = new Date().toISOString();
    this.save(HINT_GLOBAL);
    await this.flush();
  }

  /**
   * 把上一个进程遗留的 active job 收敛成 failed，返回收敛条数。
   *
   * 这些 job 的执行体只活在进程内存里：CDS 在 begin 与 finish 之间重启，就再也没人
   * 能调 finishInfraMaintenanceJob，而这条记录会永远出现在 listActive 里，让此后每一次
   * 凭据轮换都撞 rotation.active_jobs_in_progress，且没有任何途径清掉。
   * 同 ReleaseService.reconcileInterruptedReleases 的思路：守卫本身是「卡死」的放大器，
   * 所以在读取点先收割一次再判定（concurrency-gate-discipline 五件套之「周期收敛」）。
   */
  reconcileOrphanedInfraMaintenanceJobs(): number {
    const jobs = this.state.infraMaintenanceJobs || [];
    let reconciled = 0;
    for (const job of jobs) {
      if (job.status !== 'active') continue;
      if (job.ownerGeneration === INFRA_MAINTENANCE_OWNER_GENERATION) continue;
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      reconciled += 1;
    }
    if (reconciled > 0) this.save(HINT_GLOBAL);
    return reconciled;
  }

  listActiveInfraMaintenanceJobs(filter: {
    projectId?: string;
    serviceId?: string;
    runtime?: InfraMaintenanceJob['runtime'];
  } = {}): InfraMaintenanceJob[] {
    // 先收割遗留，再判定——否则一次重启就能把凭据轮换永久钉死。
    this.reconcileOrphanedInfraMaintenanceJobs();
    return (this.state.infraMaintenanceJobs || []).filter((job) => {
      if (job.status !== 'active') return false;
      if (filter.projectId && job.projectId !== filter.projectId) return false;
      if (filter.serviceId && job.serviceId !== filter.serviceId) return false;
      if (filter.runtime && job.runtime !== filter.runtime) return false;
      return true;
    }).map((job) => ({ ...job }));
  }

  // ── CDS peers (remote CDS instances trusted for data migration) ──

  getCdsPeers(): CdsPeer[] {
    return this.state.cdsPeers || [];
  }

  getCdsPeer(id: string): CdsPeer | undefined {
    return (this.state.cdsPeers || []).find(p => p.id === id);
  }

  addCdsPeer(peer: CdsPeer): void {
    if (!this.state.cdsPeers) this.state.cdsPeers = [];
    this.state.cdsPeers.push(peer);
  }

  updateCdsPeer(id: string, updates: Partial<CdsPeer>): void {
    const list = this.state.cdsPeers || [];
    const idx = list.findIndex(p => p.id === id);
    if (idx === -1) throw new Error(`CDS 密钥 "${id}" 不存在`);
    Object.assign(list[idx], updates);
  }

  removeCdsPeer(id: string): void {
    this.state.cdsPeers = (this.state.cdsPeers || []).filter(p => p.id !== id);
  }

  /**
   * Resolve the Docker host IP for infra services.
   * Priority: customEnv.CDS_DOCKER_HOST > process.env.CDS_DOCKER_HOST > default.
   *
   * 判定本体在 services/infra-publish.ts —— 它同时是**端口绑定地址**的来源。
   * 两者必须是同一个值：注入给应用的连接串写的是这个地址，容器就得能在这个
   * 地址上连到库。此前这份判定在本文件与 ReplicaSetService 各写一份，分裂
   * 一旦漂移就是「连接串指向 A、端口绑在 B」——编译过、测试绿，只有真连库时才炸。
   */
  private resolveDockerHost(): string {
    // Docker host is a cross-project concern, read from the global scope.
    return resolveDockerBridgeHost({ globalEnv: this.state.customEnv?.[GLOBAL_ENV_SCOPE] });
  }

  /**
   * infra 宿主端口该绑在哪几个地址上。ContainerService 通过适配器取这个值，
   * 保证「绑定地址」与上面 `resolveDockerHost()` 注入的连接串同源。
   */
  getInfraPublishHosts(): string[] {
    return resolveInfraPublishHosts({ bridgeHost: this.resolveDockerHost() });
  }

  /**
   * Build CDS_* env vars from all running infra services.
   * Auto-generates predictable env var names based on service ID:
   *   CDS_HOST               — Docker host IP
   *   CDS_<SERVICE>_PORT     — Allocated host port (e.g., CDS_MONGODB_PORT=37821)
   *   CDS_<SERVICE>_HOST     — Per-service host (currently same as CDS_HOST)
   *
   * These can be referenced in app service environments as ${CDS_MONGODB_PORT} etc.
   */
  // ── 数据台账（数据库隔离收敛 3，2026-09-03）──
  // 唯一入口；调用方不直接碰 state.dbLedger。

  getDbLedger(projectId: string): DbLedgerEntry[] {
    return (this.state.dbLedger || []).filter((e) => e.projectId === projectId);
  }

  getDbLedgerEntry(id: string): DbLedgerEntry | undefined {
    return (this.state.dbLedger || []).find((e) => e.id === id);
  }

  /** 按 id 新增或整条替换；不 save，调用方决定落盘时机 */
  upsertDbLedgerEntry(entry: DbLedgerEntry): void {
    if (!this.state.dbLedger) this.state.dbLedger = [];
    const idx = this.state.dbLedger.findIndex((e) => e.id === entry.id);
    if (idx >= 0) this.state.dbLedger[idx] = entry;
    else this.state.dbLedger.push(entry);
  }

  // ── ConfigSnapshot / DestructiveOperationLog (2026-04-22) ──
  //
  // See types.ts ConfigSnapshot + DestructiveOperationLog docs. These helpers
  // are the single entry point for all snapshot operations — callers never
  // touch `state.configSnapshots` directly.

  /** 保留最近多少条配置快照。越多越占 state.json，30 够常规回滚用。 */
  static readonly CONFIG_SNAPSHOT_LIMIT = 30;

  private retirementSnapshotDigests(): Set<string> {
    return new Set(Object.values(this.state.branches || {}).flatMap(b => b.retirementSnapshotDigest ? [b.retirementSnapshotDigest] : []));
  }

  isRetirementSnapshot(id: string): boolean {
    return this.retirementSnapshotDigests().has(storageProvisionDigest(id));
  }

  getConfigSnapshots(projectId?: string | null): ConfigSnapshot[] {
    const all = this.state.configSnapshots || [];
    if (projectId === undefined) return all.slice();
    // null 表示查"全局"快照（projectId 为空的），undefined 表示全部
    return all.filter(s => (s.projectId ?? null) === (projectId ?? null));
  }

  getConfigSnapshot(id: string): ConfigSnapshot | undefined {
    return (this.state.configSnapshots || []).find(s => s.id === id);
  }

  /**
   * 拍一份当前配置的快照。默认抓取全局（四件套）。
   * trigger 必须是已定义的枚举；label 是人类可读描述。
   * 返回快照对象（便于 caller 记录 snapshotId 到 DestructiveOperationLog）。
   */
  createConfigSnapshot(params: {
    trigger: ConfigSnapshot['trigger'];
    label: string;
    projectId?: string | null;
    triggeredBy?: string;
  }): ConfigSnapshot {
    // 波3 配置树:分支层配置一并入快照(只收有配置的分支,控体积;projectId 过滤对齐快照 scope)。
    const branchConfigs: NonNullable<ConfigSnapshot['payload']['branchConfigs']> = {};
    for (const [branchId, branch] of Object.entries(this.state.branches)) {
      if (params.projectId && (branch.projectId || 'default') !== params.projectId) continue;
      const hasOverrides = branch.profileOverrides && Object.keys(branch.profileOverrides).length > 0;
      const hasExtras = branch.extraProfiles && branch.extraProfiles.length > 0;
      const hasExclusions = !!branch.excludedProjectProfileIds?.length;
      if (!hasOverrides && !hasExtras && !hasExclusions && !branch.derivedFromBranchId) continue;
      branchConfigs[branchId] = JSON.parse(JSON.stringify({
        ...(hasOverrides ? { profileOverrides: branch.profileOverrides } : {}),
        ...(hasExtras ? { extraProfiles: branch.extraProfiles } : {}),
        ...(hasExclusions ? { excludedProjectProfileIds: branch.excludedProjectProfileIds } : {}),
        ...(branch.derivedFromBranchId ? {
          derivedFromBranchId: branch.derivedFromBranchId,
          derivedFromBranchName: branch.derivedFromBranchName,
          derivedAt: branch.derivedAt,
        } : {}),
      }));
    }
    // branchConfigs **总是**写入(即使空对象):回滚的对称语义依赖它区分「新快照拍照时
    // 确无分支配置(空对象 → 回滚要清掉事后新增的配置)」vs「旧快照没拍过分支层
    // (字段缺失 → 回滚 no-op,向后兼容)」。
    const payload = {
      buildProfiles: JSON.parse(JSON.stringify(this.state.buildProfiles)),
      customEnv: JSON.parse(JSON.stringify(this.state.customEnv)),
      infraServices: JSON.parse(JSON.stringify(this.state.infraServices)),
      routingRules: JSON.parse(JSON.stringify(this.state.routingRules)),
      branchConfigs,
    };
    const serialized = JSON.stringify(payload);
    const snapshot: ConfigSnapshot = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      projectId: params.projectId ?? null,
      trigger: params.trigger,
      label: params.label,
      triggeredBy: params.triggeredBy,
      payload,
      sizeBytes: Buffer.byteLength(serialized, 'utf-8'),
    };
    if (!this.state.configSnapshots) this.state.configSnapshots = [];
    this.state.configSnapshots.push(snapshot);
    // LRU 淘汰
    if (this.state.configSnapshots.length > StateService.CONFIG_SNAPSHOT_LIMIT) {
      const pins = this.retirementSnapshotDigests();
      const ordinary = this.state.configSnapshots.findIndex(s => !pins.has(storageProvisionDigest(s.id)));
      if (ordinary >= 0) this.state.configSnapshots.splice(ordinary, 1);
    }
    this.save();
    return snapshot;
  }

  /**
   * 回滚：从快照恢复四件套。不会触碰 branches / logs / projects / runtime 字段。
   * 回滚前先自拍一份当前状态（trigger='pre-destructive'），以防回滚本身也是误操作。
   */
  /** A config rollback cannot erase ownership metadata established by P.
   * This is a pure preflight before even the pre-rollback backup snapshot.
   */
  private assertStorageSnapshotRollbackAllowed(target: ConfigSnapshot): void {
    for (const p of target.payload.buildProfiles) this.guardExpressProfile(p, this.getBuildProfile(p.id));
    for (const [id, snap] of Object.entries(target.payload.branchConfigs || {})) {
      const b = this.getBranch(id);
      if (b && (!target.projectId || b.projectId === target.projectId) && githubExpressLocked(this.getProject(b.projectId))) {
        this.assertExpressBranch(snap);
      }
    }
    // A global snapshot cannot silently reinstate a deliberately omitted legacy service.
    for (const branch of Object.values(this.state.branches)) {
      if (target.projectId && branch.projectId !== target.projectId) continue;
      const before = branch.excludedProjectProfileIds || [];
      const after = target.payload.branchConfigs?.[branch.id]?.excludedProjectProfileIds || [];
      const retired = retiredExtraIds(branch);
      if (retired.length && !(Date.parse(target.createdAt) > Date.parse(branch.retiredExtraProfilesAt || ''))) {
        throw new Error('快照与当前退役清单不一致，请使用当前项目配置重新部署');
      }
      if (before.length || after.length || retired.length) {
        const snap = target.payload.branchConfigs?.[branch.id];
        if (JSON.stringify(before) !== JSON.stringify(after)
          || JSON.stringify(branch.profileOverrides || {}) !== JSON.stringify(snap?.profileOverrides || {})
          || JSON.stringify(branch.extraProfiles || []) !== JSON.stringify(snap?.extraProfiles || [])
          || JSON.stringify(this.getBuildProfilesForProject(branch.projectId)) !== JSON.stringify(target.payload.buildProfiles.filter(p => p.projectId === branch.projectId))) {
          throw new Error('请先沿本分支隔离入口停止并对账，再恢复不同的服务配置');
        }
      }
    }

    const refuse = () => { throw new Error('storage_retained_service_delete_refused: 回滚会覆盖已分配或待确认存储的完整配置，请保留原配置并使用停止'); };
    const same = (left: unknown, right: unknown) => storageProvisionDigest(left) === storageProvisionDigest(right);
    const infraTargets = new Map<string, {projectId: string; id: string}>();
    const addInfra = (projectId: string, id: string) => infraTargets.set(JSON.stringify([projectId,id]), {projectId,id});
    // Existing owner-bound declarations also retain identity without a P journal.
    // Match ordinary deletion's denominator before an older snapshot replaces it.
    for (const service of this.state.infraServices)
      if (service.volumes?.some(volume=>volume.storage !== undefined)) addInfra(service.projectId || 'default',service.id);
    for (const row of Object.values(this.state.storageBirths || {}))
      if (row.binding.scope === 'project-shared') addInfra(row.binding.projectId,row.binding.serviceId);
    for (const row of [...this.storageProvisionDrafts.values(),...Object.values(this.state.storageProvisionPublications || {})])
      addInfra(row.service.projectId || 'default',row.service.id);
    for (const {projectId,id} of infraTargets.values()) {
      const select = (rows: InfraService[]) => rows.filter(row => (row.projectId || 'default') === projectId && row.id === id);
      // A private held service remains private: an old snapshot cannot publish it.
      if (!same(select(this.state.infraServices),select(target.payload.infraServices))) refuse();
      if (!same(this.state.customEnv?.[projectId],target.payload.customEnv?.[projectId])
        || !same(this.state.customEnv?.[GLOBAL_ENV_SCOPE],target.payload.customEnv?.[GLOBAL_ENV_SCOPE])) refuse();
    }
    const profileProjects = new Set<string>([
      ...activeImports(this.state.storageInstanceId).filter(({owner})=>!target.projectId || target.projectId===owner.projectId).map(({owner})=>owner.projectId),
      ...this.state.buildProfiles.filter(profile=>profile.cacheMounts?.some(mount=>mount.storage !== undefined)).map(profile=>profile.projectId || 'default'),
      ...Object.values(this.state.branches).filter(branch=>[
        ...Object.values(branch.profileOverrides || {}),...(branch.extraProfiles || []),
      ].some(profile=>(profile as Partial<BuildProfile>).cacheMounts?.some(mount=>mount.storage !== undefined))).map(branch=>branch.projectId || 'default'),
      ...Object.values(this.state.storageBirths || {}).filter(row=>row.binding.scope==='branch-private').map(row=>row.binding.projectId),
      ...this.profileStorageDrafts.values(),
      ...Object.values(this.state.profileStoragePublications || {}).map(row=>row.binding),
      ...Object.values(this.state.profileStorageBindings || {}),
    ].map(row=>typeof row==='string'?row:row.target.projectId));
    const projectRows = <T extends {projectId?: string}>(rows: T[], projectId: string) => rows.filter(row=>(row.projectId || 'default')===projectId);
    for (const projectId of profileProjects) {
      // Preserve this project's declarations and dependency/env configuration;
      // another project's unrelated rollback remains available.
      if (!same(projectRows(this.state.buildProfiles,projectId),projectRows(target.payload.buildProfiles,projectId))
        || !same(projectRows(this.state.infraServices,projectId),projectRows(target.payload.infraServices,projectId))
        || !same(projectRows(this.state.routingRules,projectId),projectRows(target.payload.routingRules,projectId))
        || !same(this.state.customEnv?.[projectId],target.payload.customEnv?.[projectId])
        || !same(this.state.customEnv?.[GLOBAL_ENV_SCOPE],target.payload.customEnv?.[GLOBAL_ENV_SCOPE])) refuse();
      if (target.payload.branchConfigs && (!target.projectId || target.projectId === projectId)) {
        for (const branch of Object.values(this.state.branches).filter(row=>(row.projectId || 'default')===projectId)) {
          const pick = (row: typeof branch | NonNullable<ConfigSnapshot['payload']['branchConfigs']>[string]) => ({
            profileOverrides: row.profileOverrides && Object.keys(row.profileOverrides).length ? row.profileOverrides : undefined,
            extraProfiles: row.extraProfiles?.length ? row.extraProfiles : undefined,
            excludedProjectProfileIds: row.excludedProjectProfileIds?.length ? row.excludedProjectProfileIds : undefined,
            ...(row.derivedFromBranchId ? {derivedFromBranchId:row.derivedFromBranchId,derivedFromBranchName:row.derivedFromBranchName,derivedAt:row.derivedAt} : {}),
          });
          if (!same(pick(branch),pick(target.payload.branchConfigs[branch.id] || {}))) refuse();
        }
      }
    }
  }

  rollbackToConfigSnapshot(id: string, triggeredBy?: string): ConfigSnapshot {
    const target = this.getConfigSnapshot(id);
    if (!target) throw new Error(`ConfigSnapshot not found: ${id}`);
    this.assertStorageSnapshotRollbackAllowed(target);

    this.createConfigSnapshot({
      trigger: 'pre-destructive',
      label: `回滚到「${target.label}」前的自动备份`,
      projectId: target.projectId,
      triggeredBy,
    });

    this.state.buildProfiles = JSON.parse(JSON.stringify(target.payload.buildProfiles));
    this.state.customEnv = JSON.parse(JSON.stringify(target.payload.customEnv));
    this.state.infraServices = JSON.parse(JSON.stringify(target.payload.infraServices));
    this.state.routingRules = JSON.parse(JSON.stringify(target.payload.routingRules));
    // 波3 配置树:分支层回滚。仅恢复**仍存在**的分支(快照后新建的不动、已删的不复活);
    // 旧快照无 branchConfigs → no-op(向后兼容,零迁移)。快照 scope 为项目时,
    // 该项目下「快照里没有配置、现在有了」的分支也要清掉(对称恢复到拍照时刻)。
    if (target.payload.branchConfigs) {
      const snapConfigs = target.payload.branchConfigs;
      for (const [branchId, branch] of Object.entries(this.state.branches)) {
        if (target.projectId && (branch.projectId || 'default') !== target.projectId) continue;
        const snap = snapConfigs[branchId];
        if (snap) {
          if (snap.profileOverrides) branch.profileOverrides = JSON.parse(JSON.stringify(snap.profileOverrides));
          else delete branch.profileOverrides;
          if (snap.excludedProjectProfileIds?.length) branch.excludedProjectProfileIds = [...snap.excludedProjectProfileIds];
          else delete branch.excludedProjectProfileIds;
          if (snap.extraProfiles) branch.extraProfiles = JSON.parse(JSON.stringify(snap.extraProfiles));
          else delete branch.extraProfiles;
          if (snap.derivedFromBranchId) {
            branch.derivedFromBranchId = snap.derivedFromBranchId;
            branch.derivedFromBranchName = snap.derivedFromBranchName;
            branch.derivedAt = snap.derivedAt;
          } else {
            delete branch.derivedFromBranchId;
            delete branch.derivedFromBranchName;
            delete branch.derivedAt;
          }
        } else {
          // 拍照时该分支没有任何分支层配置 → 恢复为无配置
          delete branch.profileOverrides;
          delete branch.extraProfiles;
          delete branch.excludedProjectProfileIds;
          delete branch.derivedFromBranchId;
          delete branch.derivedFromBranchName;
          delete branch.derivedAt;
        }
      }
    }
    this.save();
    return target;
  }

  deleteConfigSnapshot(id: string): boolean {
    if (!this.state.configSnapshots || this.isRetirementSnapshot(id)) return false;
    const before = this.state.configSnapshots.length;
    this.state.configSnapshots = this.state.configSnapshots.filter(s => s.id !== id);
    const changed = this.state.configSnapshots.length !== before;
    if (changed) this.save();
    return changed;
  }

  // 破坏性操作日志 —— 紧急还原抽屉从这里取数据

  /** UNDO_WINDOW_MS —— 超过这个时间窗不再显示「撤销」按钮（防止太老的操作误恢复）。 */
  static readonly UNDO_WINDOW_MS = 30 * 60 * 1000;

  getDestructiveOps(): DestructiveOperationLog[] {
    return (this.state.destructiveOps || []).slice();
  }

  recordDestructiveOp(partial: Omit<DestructiveOperationLog, 'id' | 'at' | 'undoable' | 'undoneAt'>): DestructiveOperationLog {
    const entry: DestructiveOperationLog = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      undoable: true,
      ...partial,
    };
    if (!this.state.destructiveOps) this.state.destructiveOps = [];
    this.state.destructiveOps.push(entry);
    // 保留最近 100 条
    if (this.state.destructiveOps.length > 100) {
      this.state.destructiveOps = this.state.destructiveOps.slice(-100);
    }
    this.save();
    return entry;
  }

  markDestructiveOpUndone(id: string): DestructiveOperationLog | null {
    const entry = (this.state.destructiveOps || []).find(op => op.id === id);
    if (!entry) return null;
    entry.undoable = false;
    entry.undoneAt = new Date().toISOString();
    this.save();
    return entry;
  }

  /** 计算当前还在撤销窗口内的操作，用于 UI 判定是否显示「撤销」按钮。 */
  isDestructiveOpUndoable(op: DestructiveOperationLog): boolean {
    if (!op.undoable) return false;
    const age = Date.now() - new Date(op.at).getTime();
    return age <= StateService.UNDO_WINDOW_MS;
  }

  getCdsEnvVars(projectId?: string | null): Record<string, string> {
    const dockerHost = this.resolveDockerHost();
    const result: Record<string, string> = {
      CDS_HOST: dockerHost,
    };
    for (const svc of this.state.infraServices) {
      if (projectId && (svc.projectId || 'default') !== projectId) continue;
      if (svc.status !== 'running') continue;
      const envKey = `CDS_${svc.id.toUpperCase().replace(/-/g, '_')}_PORT`;
      result[envKey] = String(svc.hostPort);
      // Per-service host (allows future per-service host override)
      const hostKey = `CDS_${svc.id.toUpperCase().replace(/-/g, '_')}_HOST`;
      result[hostKey] = dockerHost;
      // 只发地址不发凭据，服务一旦开了认证，消费方容器启动即崩（NOAUTH）——
      // 而 CDS 自己存着那对账号口令。判据与已知边界见 infra-credential-env.ts。
      //
      // svc.env 存的是**未展开的模板**（compose 导入的服务里 MYSQL_USER 常常就是
      // 字面的 `${CDS_MYSQL_USER}`）。容器启动、数据工作台、数据操作三处都是先解析
      // 再用，这里必须走同一套，否则会把占位符当口令发出去。解析器对解不出来的模板
      // 返回空字符串，正好落到派生函数「没口令就什么都不发」那条路上。
      const resolvedSvcEnv = resolveEnvTemplates(
        svc.env || {},
        this.getCustomEnv(svc.projectId || 'default'),
      );
      // 启动参数也要一起送进去，并且同样先解析模板：redis 这类服务「env 里有口令」
      // 不等于「服务端在校验它」，判据要看命令行上有没有 --requirepass / --aclfile。
      // 与认证门禁同一口径；证不出来就不发凭据，免得把本来能裸连的消费方弄坏。
      const svcCustomEnv = this.getCustomEnv(svc.projectId || 'default');
      Object.assign(
        result,
        deriveInfraCredentialEnv(
          svc.id,
          resolvedSvcEnv,
          { host: dockerHost, port: svc.hostPort },
          {
            command: resolveCommandTemplate(svc.command, svcCustomEnv),
            entrypoint: resolveCommandTemplate(svc.entrypoint, svcCustomEnv),
          },
        ),
      );
    }
    return result;
  }

  // ── Acceptance reports (CDS self-hosted, 2026-06-20) ──
  //
  // Report bodies (potentially large HTML) live on disk under
  // `<dataDir>/reports/<id>.<ext>`. Only lightweight metadata is kept in
  // state.json. `<dataDir>` is the project data dir — the parent of the
  // cache base (`getCacheBase()` returns `<dataDir>/cache`), so reports sit
  // alongside cache rather than inside it.

  /** Host-side dir holding report content files. Created lazily on write. */
  getReportsBase(): string {
    return path.join(path.dirname(this.getCacheBase()), 'reports');
  }

  private reportFilePath(meta: Pick<AcceptanceReportMeta, 'id' | 'format'>): string {
    const ext = meta.format === 'md' ? 'md' : 'html';
    return path.join(this.getReportsBase(), `${meta.id}.${ext}`);
  }

  /**
   * List report metadata, newest first, optionally filtered by project and/or
   * folder. `folderId` semantics:
   *   - undefined → no folder filtering (all reports in the project scope)
   *   - null      → only reports NOT in any folder (未归类)
   *   - '<id>'    → only reports in that folder
   */
  listAcceptanceReports(
    projectId?: string | null,
    folderId?: string | null,
    updatedSince?: string | null,
  ): AcceptanceReportMeta[] {
    const all = this.state.acceptanceReports || [];
    let filtered = projectId ? all.filter((r) => (r.projectId || null) === projectId) : all;
    if (folderId !== undefined) {
      filtered = filtered.filter((r) => (r.folderId || null) === (folderId || null));
    }
    // 增量消费（peer-sync / MAP 拉取）：只返回 updatedAt 严格晚于游标的报告。
    if (updatedSince) {
      filtered = filtered.filter((r) => (r.updatedAt || r.createdAt) > updatedSince);
    }
    return [...filtered].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  getAcceptanceReport(id: string): AcceptanceReportMeta | undefined {
    return (this.state.acceptanceReports || []).find((r) => r.id === id);
  }

  getCodeReviewSettings(): import('./code-review-settings.js').CodeReviewSettings | undefined {
    return this.state.codeReviewSettings ? structuredClone(this.state.codeReviewSettings) : undefined;
  }

  async setCodeReviewSettings(settings: import('./code-review-settings.js').CodeReviewSettings): Promise<void> {
    this.state.codeReviewSettings = structuredClone(settings);
    this.save(HINT_GLOBAL);
    await this.flush();
  }

  listCodeReviewTasks(projectId?: string): import('../shared/code-review.js').CodeReviewTask[] {
    return structuredClone((this.state.codeReviewTasks || [])
      .filter((task) => !projectId || task.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  getCodeReviewTask(id: string): import('../shared/code-review.js').CodeReviewTask | undefined {
    const task = (this.state.codeReviewTasks || []).find((row) => row.id === id);
    return task ? structuredClone(task) : undefined;
  }

  async putCodeReviewTask(task: import('../shared/code-review.js').CodeReviewTask): Promise<void> {
    const rows = this.state.codeReviewTasks ||= [];
    const index = rows.findIndex((row) => row.id === task.id);
    if (index < 0) rows.push(structuredClone(task));
    else rows[index] = structuredClone(task);
    this.save(HINT_GLOBAL);
    await this.flush();
  }

  /** Read the raw content of a report from disk, or undefined if missing. */
  readAcceptanceReportContent(id: string): string | undefined {
    const meta = this.getAcceptanceReport(id);
    if (!meta) return undefined;
    try {
      return fs.readFileSync(this.reportFilePath(meta), 'utf-8');
    } catch {
      return undefined;
    }
  }

  /** 回填只读权威正文。对象读取失败不能用过期缓存代替，也不创建或刷新缓存。 */
  async readReportForVideoBackfill(meta: AcceptanceReportMeta, signal: AbortSignal): Promise<string | undefined> {
    if (meta.storage === 'object' || meta.objectKey) {
      return meta.objectKey ? (await this.reportObjects.get(meta.objectKey, signal)) ?? undefined : undefined;
    }
    return fs.promises.readFile(this.reportFilePath(meta), { encoding: 'utf8', signal });
  }

  /**
   * Async variant of readAcceptanceReportContent — offloads disk I/O to the
   * libuv threadpool instead of blocking the event loop. peer-sync export builds
   * a bundle reading many report bodies; doing those reads synchronously stalls
   * the single-process CDS server during a MAP pull (Cursor Bugbot High).
   */
  async readAcceptanceReportContentAsync(id: string, options: { requireObjectStorage?: boolean } = {}): Promise<string | undefined> {
    const meta = this.getAcceptanceReport(id);
    if (!meta) return undefined;
    // 任务要求持久归档时必须核实权威对象，不能用仍在本地的缓存掩盖对象丢失。
    if (options.requireObjectStorage) {
      if (meta.storage !== 'object' || !meta.objectKey) return undefined;
      return (await this.reportObjects.get(meta.objectKey)) ?? undefined;
    }
    // 本地盘现在只是读缓存：命中就用，未命中不代表正文没了。
    try {
      return await fs.promises.readFile(this.reportFilePath(meta), 'utf-8');
    } catch {
      // 落到对象存储——这才是正文的权威地址。
    }
    if (!meta.objectKey) return undefined;
    const content = await this.reportObjects.get(meta.objectKey);
    if (content == null) return undefined;
    /*
     * 回填缓存：同一份报告常被连续读（列表预览 → 详情 → 导出），
     * 但回填失败绝不能影响本次返回，磁盘满的时候正文照样要读得出来。
     *
     * 写法与写入路径同一套「临时文件 + 原子改名」：直接 writeFile 会先截断目标，
     * 写到一半失败就留下半份文件；本次请求返回的是对象存储取回的正确正文，**下一次**
     * 请求却会本地优先命中那半份，从此一直端出残缺正文，而且不报错
     *（Codex review 抓到）。失败时连临时文件带坏缓存一起清掉。
     */
    const cachePath = this.reportFilePath(meta);
    const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fs.promises.mkdir(this.getReportsBase(), { recursive: true });
      await fs.promises.writeFile(tmpPath, content, 'utf-8');
      await fs.promises.rename(tmpPath, cachePath);
    } catch {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      await fs.promises.rm(cachePath, { force: true, recursive: true }).catch(() => {});
    }
    return content;
  }

  /**
   * 正文当前处于什么状态——供 API 给出可读原因，而不是甩一个裸 404。
   *
   * 三种「读不到」的成因必须分开说：没配对象存储导致正文只在本地（会随容器蒸发）、
   * 历史报告本来就没进对象存储、以及对象存储里也确实没有。混成一句
   * 「HTTP 404」正是用户看到的那一屏。
   */
  describeAcceptanceReportStorage(meta: AcceptanceReportMeta, opts: { bodyMissing?: boolean } = {}): {
    durable: boolean;
    reason: string | null;
  } {
    if (meta.objectKey) {
      // 第四种成因：元数据说它在对象存储里，可是取不回来——桶里没有、凭据换了、
      // 或者对象存储本身不可达。它与「历史报告没进过对象存储」的下一步动作完全不同
      // （一个是去查桶和网络，一个是无法挽回只能重跑），压成同一句「正文已丢失」
      // 等于把最需要原因的那一屏的原因扔了。
      if (opts.bodyMissing) {
        return {
          durable: true,
          reason: `正文登记在对象存储的 ${meta.objectKey}，但这次取不回来：桶里没有该对象，或凭据/网络不通。这不是历史数据缺失，去查对象存储配置与连通性`,
        };
      }
      return { durable: true, reason: null };
    }
    if (meta.storage === 'local') {
      return { durable: false, reason: '归档时未配置对象存储，正文只写在容器本地盘，容器重建后会丢失' };
    }
    return { durable: false, reason: '本报告归档于正文入对象存储之前，正文可能已随容器重建丢失' };
  }

  // ── Report inline-image assets (content-addressed, 2026-06-26) ──
  //
  // Report HTML used to embed screenshots as inline `data:image;base64,...`,
  // which bloats the body and — when a report is pulled into another system's
  // knowledge base — carries base64 into a place that forbids it. CDS now
  // extracts those images at ingest, stores them content-addressed on disk, and
  // rewrites the body to absolute HTTPS URLs served by
  // `GET /api/reports/assets/:name`. This IS CDS's own object storage; no
  // external bucket / S3 SDK is required (base64 was only ever a stopgap from
  // before CDS had any asset store).

  /** Host-side dir holding extracted report image assets. Created on write. */
  getReportAssetsBase(): string {
    return path.join(path.dirname(this.getCacheBase()), 'report-assets');
  }

  /**
   * Persist a content-addressed report asset (immutable). `name` is
   * `<sha256>.<ext>`; an existing file is left untouched — same bytes hash to
   * the same name, so re-writes are pure no-ops and dedup is free. `name` is
   * basename-sanitized as defense-in-depth against path traversal.
   */
  writeReportAsset(name: string, data: Buffer): void {
    const safe = path.basename(name);
    const dir = this.getReportAssetsBase();
    const file = path.join(dir, safe);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, data);
  }

  /** Shared canonical image normalization for ingestion and immutable task binding. */
  async normalizeReportInlineImages(content: string, base: string): Promise<{ content: string; extracted: number }> {
    const DATA_IMG_RE = /data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)/g;
    const MIME_EXT: Record<string, string> = {
      png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', 'svg+xml': 'svg',
    };
    let extracted = 0;
    // replace 回调不能 await——先同步改写正文并收集待写资产，最后统一异步落盘
    //（2026-07-09：截图资产原来 writeFileSync，MB 级整图会阻塞单进程服务器）。
    const pendingWrites = new Map<string, Buffer>();
    const out = content.replace(DATA_IMG_RE, (whole: string, mime: string, b64: string) => {
      const clean = b64.replace(/\s+/g, '');
      if (!clean) return whole;
      let buf: Buffer;
      try {
        buf = Buffer.from(clean, 'base64');
      } catch {
        return whole;
      }
      if (!buf.length) return whole;
      const ext = MIME_EXT[mime.toLowerCase()] || 'png';
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      const name = `${hash}.${ext}`;
      pendingWrites.set(name, buf); // 内容寻址，同名去重
      extracted += 1;
      const rel = `/api/reports/assets/${name}`;
      return base ? `${base}${rel}` : rel;
    });
    await Promise.all(
      [...pendingWrites.entries()].map(([name, buf]) => this.writeReportAssetAsync(name, buf)),
    );
    return { content: out, extracted };
  }

  /**
   * Async variant of writeReportAsset — HTTP 请求路径必须用这个
   * （routes/reports.ts），同步版仅供测试/非请求路径使用。
   * 截图资产是整图 Buffer，同步写会阻塞单进程服务器。
   */
  async writeReportAssetAsync(name: string, data: Buffer): Promise<void> {
    const safe = path.basename(name);
    const dir = this.getReportAssetsBase();
    const file = path.join(dir, safe);
    try {
      await fs.promises.access(file);
      return; // content-addressed：同名即同内容，已存在就跳过
    } catch { /* not exists — write below */ }
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, data);
  }

  /**
   * 校验资产名并返回磁盘路径 + content-type，不读文件内容。
   * 供路由用 fs.createReadStream 流式响应（避免整图 readFileSync 进内存
   * 再一次性写 res）。名字非法时返回 undefined；文件是否存在由调用方
   * 通过流的 error 事件处理。
   */
  resolveReportAssetFile(name: string): { filePath: string; contentType: string } | undefined {
    const safe = path.basename(name);
    if (safe !== name || !/^[a-f0-9]{16,64}\.[a-z0-9]+$/i.test(safe)) return undefined;
    const ext = safe.slice(safe.lastIndexOf('.') + 1).toLowerCase();
    const contentType =
      ext === 'png' ? 'image/png'
      : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp'
      : ext === 'svg' ? 'image/svg+xml'
      : 'application/octet-stream';
    return { filePath: path.join(this.getReportAssetsBase(), safe), contentType };
  }

  /** Read a stored report asset (data + content-type), or undefined when the
   *  name is illegal / file missing. Only `<hex>.<ext>` names are accepted.
   *  HTTP 路由不要用这个（整图 readFileSync 阻塞事件循环）——用
   *  resolveReportAssetFile + createReadStream 流式响应。 */
  readReportAsset(name: string): { data: Buffer; contentType: string } | undefined {
    const resolved = this.resolveReportAssetFile(name);
    if (!resolved) return undefined;
    try {
      const data = fs.readFileSync(resolved.filePath);
      return { data, contentType: resolved.contentType };
    } catch {
      return undefined;
    }
  }

  /**
   * Create a report: write the content file to disk + persist metadata.
   * `content` byte length is recorded; the metadata id is generated here so
   * callers cannot collide. Returns the stored metadata.
   */
  createAcceptanceReport(input: {
    classification?: import('../shared/notification-templates.js').ReportClassification;
    monitorEvent?: import('./notification-report.js').ReportMonitorEvent;
    reportType?: 'acceptance' | 'code-review';
    reviewTaskId?: string;
    scheduledJobRunId?: string;
    title: string;
    format: 'html' | 'md';
    content: string;
    projectId?: string | null;
    branchId?: string | null;
    folderId?: string | null;
    verdict?: 'pass' | 'conditional' | 'fail' | null;
    tier?: string | null;
    defectCounts?: Record<string, number> | null;
    commitSha?: string | null;
    branch?: string | null;
    prNumber?: number | null;
    deployMode?: string | null;
    sourceId?: string | null;
    inlineAssetBaseUrl?: string;
    sourcePath?: string | null;
    contentHash?: string | null;
    publishedAt?: string | null;
    createdBy?: string;
    /**
     * 只给种子数据用：把归档时刻放到过去，好让演示数据有真实的时间分布。
     * 业务路径一律不要传它——归档时刻由系统定，让调用方自报会让台账可被伪造。
     */
    createdAt?: string;
  }): AcceptanceReportMeta {
    const meta = this.buildAcceptanceReportMeta(input, reportHasVideo(input.content, input.format));
    fs.mkdirSync(this.getReportsBase(), { recursive: true });
    fs.writeFileSync(this.reportFilePath(meta), input.content, 'utf-8');
    // 同步路径只剩首启种子数据在用（对象存储是异步的，塞不进同步签名）。
    // 它写的就是本地盘，那就如实标 local——宁可标成「会丢」，也不许标成持久而骗人。
    meta.storage = 'local';
    meta.objectKey = null;
    this.state.acceptanceReports!.push(meta);
    this.save(HINT_GLOBAL);
    return meta;
  }

  /** 识别结果独立于正文是否成功归档。null 表示识别失败，不能写成 false。 */
  private async videoForReportWrite(content: string, format: 'html' | 'md'): Promise<boolean | null> {
    try {
      return await reportHasVideoAsync(content, format);
    } catch {
      this.lastVideoDetectionFailure = Date.now();
      console.warn('[reports] 视频识别失败，标记留空。请检查解析线程并在恢复后重新统计缺失标记。');
      return null;
    }
  }

  /**
   * Async variant of createAcceptanceReport — HTTP 请求路径必须用这个
   * （报告 HTML 可达 MB 级，同步写会阻塞单进程服务器）。
   */
  async createAcceptanceReportAsync(
    input: Parameters<StateService['createAcceptanceReport']>[0],
  ): Promise<AcceptanceReportMeta> {
    const meta = this.buildAcceptanceReportMeta(input, await this.videoForReportWrite(input.content, input.format));
    // 顺序是有讲究的：先把正文写进对象存储，成功了才落元数据。
    // 反过来（先落元数据后传正文）一旦上传失败，就又造出一条点不开的幽灵记录——
    // 正是这次要根除的形状。上传抛错就整个归档失败，让调用方知道没存上。
    await this.persistAcceptanceReportContent(meta, input.content);
    this.state.acceptanceReports!.push(meta);
    this.save(HINT_GLOBAL);
    return meta;
  }

  /**
   * 把正文写到它该在的地方，并把「写到哪了」如实记进元数据。
   *
   * 配了对象存储 → 正文进对象存储（权威），本地盘写一份读缓存（尽力而为）。
   * 没配         → 只能写本地盘，且必须标 storage='local'，让上层能告诉用户
   *                「这份正文重建就没」，而不是等它变成 404 才发现。
   */
  private async persistAcceptanceReportContent(meta: AcceptanceReportMeta, content: string): Promise<void> {
    const objectKey = await this.reportObjects.put(meta, content);
    /*
     * 配了对象存储，就不许再退回本地。
     *
     * put 返回 null 只有两种成因：没配（那是有意只用本地），或者正文为空被拒收。
     * 后者在配了对象存储的实例上会一路走成「objectKey 被清掉 + storage='local'」——
     * 元数据完好、正文只剩一个空的本地文件，重建即成幽灵，而接口回 200。
     * 这正是本轮要根除的形状，所以在这里当场拒绝，而不是如实标个 local 就算交代
     *（Codex review 抓到）。路由层也拦了一道空正文，这里是纵深。
     */
    if (!objectKey && this.reportObjects.isConfigured()) {
      throw new Error(
        '对象存储已配置，但这份正文没有被收下（多半是正文为空）。'
        + '拒绝退回本地盘：那会留下一条重建即打不开的记录。',
      );
    }
    meta.objectKey = objectKey;
    meta.storage = objectKey ? 'object' : 'local';
    const cachePath = this.reportFilePath(meta);
    const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fs.promises.mkdir(this.getReportsBase(), { recursive: true });
      // 先写临时文件再原子改名：直接覆盖的话，写到一半失败就把半份正文留成了缓存，
      // 而读路径本地优先，这半份会被一直当成正文端出去。
      await fs.promises.writeFile(tmpPath, content, 'utf-8');
      await fs.promises.rename(tmpPath, cachePath);
    } catch (err) {
      // 对象存储已经收下了，本地缓存写不进去不该让归档失败。
      // 但没配对象存储时本地盘是唯一副本，写不进去就是真失败，必须抛。
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      if (!objectKey) throw err;
      // 关键：**旧缓存必须删掉**。编辑一份已归档的报告时，对象存储收下了新正文、
      // 本地缓存没更新成功，而 readAcceptanceReportContentAsync 永远本地优先——
      // 留着它等于「改成功了，但页面上永远显示改之前那一版」，而且不报错
      // （Codex review 抓到）。删掉之后下一次读会回源对象存储并回填。
      // recursive：这个路径上无论躺着什么（半份文件、甚至一个同名目录）都必须清掉，
      // 留下任何一种都会让下一次读命中它而不是回源。
      await fs.promises.rm(cachePath, { force: true, recursive: true }).catch(() => {});
    }
  }

  /** create 的元数据构建（sync/async 变体共享，无 IO）。 */
  private buildAcceptanceReportMeta(
    input: Parameters<StateService['createAcceptanceReport']>[0],
    hasVideo: boolean | null,
  ): AcceptanceReportMeta {
    if (!this.state.acceptanceReports) this.state.acceptanceReports = [];
    const now = new Date().toISOString();
    // 文件夹必须与报告同属一个项目作用域，否则忽略（防跨项目挂文件夹）。
    const folder = input.folderId
      ? (this.state.reportFolders || []).find((f) => f.id === input.folderId)
      : undefined;
    const folderId = folder && (folder.projectId || null) === (input.projectId ?? null) ? folder.id : null;
    return {
      id: crypto.randomUUID().replace(/-/g, ''),
      classification: input.classification,
      monitorEvent: input.monitorEvent,
      reportType: input.reportType,
      reviewTaskId: input.reviewTaskId,
      scheduledJobRunId: input.scheduledJobRunId,
      title: input.title,
      format: input.format,
      projectId: input.projectId ?? null,
      branchId: input.branchId ?? null,
      folderId,
      sizeBytes: Buffer.byteLength(input.content, 'utf8'),
      ...(hasVideo === null ? {} : { hasVideo }),
      verdict: input.verdict ?? null,
      tier: input.tier ?? null,
      defectCounts: input.defectCounts ?? null,
      commitSha: input.commitSha ?? null,
      branch: input.branch ?? null,
      prNumber: input.prNumber ?? null,
      deployMode: input.deployMode ?? null,
      sourceId: input.sourceId ?? null,
      inlineAssetBaseUrl: input.inlineAssetBaseUrl,
      sourcePath: input.sourcePath ?? null,
      contentHash: input.contentHash ?? null,
      publishedAt: input.publishedAt ?? null,
      createdBy: input.createdBy,
      createdAt: input.createdAt ?? now,
      updatedAt: input.createdAt ?? now,
    };
  }

  /**
   * Update a report's title and/or content. When `content` is provided the
   * disk file is rewritten and sizeBytes recomputed. Returns the updated
   * metadata, or null when the report does not exist.
   */
  updateAcceptanceReport(
    id: string,
    updates: {
      classification?: import('../shared/notification-templates.js').ReportClassification;
      monitorEvent?: import('./notification-report.js').ReportMonitorEvent;
      title?: string;
      format?: 'html' | 'md';
      content?: string;
      verdict?: 'pass' | 'conditional' | 'fail' | null;
      tier?: string | null;
      defectCounts?: Record<string, number> | null;
      commitSha?: string | null;
      branch?: string | null;
      prNumber?: number | null;
      deployMode?: string | null;
      sourceId?: string | null;
      inlineAssetBaseUrl?: string;
      sourcePath?: string | null;
      contentHash?: string | null;
      publishedAt?: string | null;
    },
  ): AcceptanceReportMeta | null {
    const meta = this.getAcceptanceReport(id);
    if (!meta) return null;
    const previousPath = this.reportFilePath(meta);
    let hasVideo: boolean | null | undefined;
    if (updates.content !== undefined || (updates.format !== undefined && updates.format !== meta.format)) {
      const source = updates.content ?? this.readAcceptanceReportContent(id);
      hasVideo = source === undefined ? null : reportHasVideo(source, updates.format ?? meta.format);
    }
    if (typeof updates.title === 'string') meta.title = updates.title;
    let formatChanged = false;
    if (updates.format !== undefined && updates.format !== meta.format) {
      meta.format = updates.format;
      formatChanged = true;
    }
    if (typeof updates.content === 'string') {
      // 正文已在对象存储时，同步路径无法把新正文传上去：本地缓存改了、对象没改，
      // 缓存一失效就把**旧正文**读回来当成当前版本——比报错难查得多。所以直接拒绝，
      // 让调用方走 updateAcceptanceReportAsync（HTTP 路径本来就用的是异步版）。
      if (meta.objectKey) {
        throw new Error('该报告正文存于对象存储，请改用 updateAcceptanceReportAsync 更新正文');
      }
      fs.mkdirSync(this.getReportsBase(), { recursive: true });
      fs.writeFileSync(this.reportFilePath(meta), updates.content, 'utf-8');
      meta.storage = 'local';
      meta.sizeBytes = Buffer.byteLength(updates.content, 'utf8');
      const nextPath = this.reportFilePath(meta);
      if (previousPath !== nextPath && fs.existsSync(previousPath)) {
        try { fs.unlinkSync(previousPath); } catch { /* best-effort cleanup of old extension */ }
      }
    } else if (formatChanged) {
      const nextPath = this.reportFilePath(meta);
      if (previousPath !== nextPath && fs.existsSync(previousPath) && !fs.existsSync(nextPath)) {
        fs.mkdirSync(this.getReportsBase(), { recursive: true });
        fs.renameSync(previousPath, nextPath);
      }
    }
    this.applyAcceptanceReportFieldUpdates(meta, updates, hasVideo);
    this.save(HINT_GLOBAL);
    return meta;
  }

  /**
   * Async variant of updateAcceptanceReport — HTTP 请求路径必须用这个
   * （PUT /reports/:id 重写 MB 级报告正文，同步写会阻塞单进程服务器）。
   */
  async updateAcceptanceReportAsync(
    id: string,
    updates: Parameters<StateService['updateAcceptanceReport']>[1],
  ): Promise<AcceptanceReportMeta | null> {
    // 同一报告从取当前格式到保存标记都要按序执行。后续请求只等待完成，不继承前次错误。
    const previous = this.reportWrites.get(id);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    this.reportWrites.set(id, pending);
    try {
      if (previous) await previous;
      const meta = this.getAcceptanceReport(id);
      if (!meta) return null;
      const previousPath = this.reportFilePath(meta);
      let hasVideo: boolean | null | undefined;
      // 同一段代码在 HTML 中是播放器，在 Markdown 代码围栏里则只是示例。
      if (updates.content !== undefined || (updates.format !== undefined && updates.format !== meta.format)) {
        // 仅改格式时，补读正文只用于识别视频，读取失败不应阻止保存格式。
        const source = updates.content ?? await this.readAcceptanceReportContentAsync(id).catch(() => {
          this.lastVideoDetectionFailure = Date.now();
          console.warn('[reports] 切换格式时未能读取正文，视频标记留空。请检查对象存储并在恢复后重新统计缺失标记。');
          return undefined;
        });
        hasVideo = source === undefined ? null : await this.videoForReportWrite(source, updates.format ?? meta.format);
      }
      /*
       * meta 就是 state 里那个**活对象**。下面任何一步抛出，路由会回 500 且不 save()，
       * 但内存里的它已经被改过了：同一个进程里后续的列表与详情会读到那个被拒绝的标题；
       * 格式更糟，reportFilePath 跟着扩展名走，本地缓存会去找另一个扩展名的文件、
       * 或者拿旧对象配上新 MIME 端出去（Codex review 抓到）。
       * 所以先拍一张快照，IO 段失败就整组回滚，让内存回到这次 PATCH 之前。
       */
      const before = {
        title: meta.title, format: meta.format,
        objectKey: meta.objectKey, storage: meta.storage, sizeBytes: meta.sizeBytes,
      };
      try {
        await this.rewriteAcceptanceReportPayloadAsync(meta, updates, previousPath);
      } catch (err) {
        Object.assign(meta, before);
        throw err;
      }
      this.applyAcceptanceReportFieldUpdates(meta, updates, hasVideo);
      this.save(HINT_GLOBAL);
      return meta;
    } finally {
      release();
      if (this.reportWrites.get(id) === pending) this.reportWrites.delete(id);
    }
  }

  /** 异步更新的 IO 段：改标题/格式、重写正文、清理旧对象与旧缓存。抛出即由调用方回滚。 */
  private async rewriteAcceptanceReportPayloadAsync(
    meta: AcceptanceReportMeta,
    updates: Parameters<StateService['updateAcceptanceReport']>[1],
    previousPath: string,
  ): Promise<void> {
    if (typeof updates.title === 'string') meta.title = updates.title;
    let formatChanged = false;
    if (updates.format !== undefined && updates.format !== meta.format) {
      meta.format = updates.format;
      formatChanged = true;
    }
    if (typeof updates.content === 'string') {
      // 与新建同一条路：正文进对象存储、本地盘当缓存、如实标记落在哪一层。
      const previousObjectKey = meta.objectKey || null;
      await this.persistAcceptanceReportContent(meta, updates.content);
      meta.sizeBytes = Buffer.byteLength(updates.content, 'utf8');
      /*
       * 改了格式 → 对象键的扩展名跟着变，旧对象就没人认领了。但这里**不删**它。
       *
       * 删要成立得有一个前提：新的 objectKey 已经持久化。而 save() 是写后即返回的
       * （Mongo 后端更是排队写），删完之后进程要是退了或者那次写盘失败，持久的元数据
       * 仍然指着刚被删掉的旧键——报告重启即不可读，而新对象成了没人认领的孤儿。
       * 一个删不掉的孤儿只占空间，一份读不出来的报告是数据丢失，两者不对等
       *（Codex review 抓到）。
       *
       * 所以旧版本留着，等一次真正的回收（判据与待办见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md）。
       */
      void previousObjectKey;
      const nextPath = this.reportFilePath(meta);
      if (previousPath !== nextPath) {
        try { await fs.promises.unlink(previousPath); } catch { /* best-effort cleanup of old extension */ }
      }
    } else if (formatChanged) {
      // 只改格式不改正文时**不动 objectKey**：正文一律按 meta.objectKey 读，
      // 键里的扩展名只是可读性，与定位无关。为了对齐扩展名去搬一次对象，
      // 等于用一次「下载+上传+删除」换零收益，还多了一个中途失败丢正文的窗口。
      const nextPath = this.reportFilePath(meta);
      if (previousPath !== nextPath) {
        // 对齐同步版守卫：仅当源存在且目标不存在才 rename
        //（fs.promises.rename 在 POSIX 上会静默覆盖已存在目标，不能裸调）。
        const prevExists = await fs.promises.access(previousPath).then(() => true, () => false);
        const nextExists = await fs.promises.access(nextPath).then(() => true, () => false);
        if (prevExists && !nextExists) {
          await fs.promises.mkdir(this.getReportsBase(), { recursive: true });
          await fs.promises.rename(previousPath, nextPath);
        }
      }
    }
  }

  /** update 的非 IO 字段应用（sync/async 变体共享）。 */
  private applyAcceptanceReportFieldUpdates(
    meta: AcceptanceReportMeta,
    updates: Parameters<StateService['updateAcceptanceReport']>[1],
    hasVideo: boolean | null | undefined,
  ): void {
    if (hasVideo === null) delete meta.hasVideo;
    else if (hasVideo !== undefined) meta.hasVideo = hasVideo;
    if (updates.classification !== undefined) meta.classification = updates.classification;
    if (updates.monitorEvent !== undefined) meta.monitorEvent = updates.monitorEvent;
    if (updates.verdict !== undefined) meta.verdict = updates.verdict;
    if (updates.tier !== undefined) meta.tier = updates.tier;
    if (updates.defectCounts !== undefined) meta.defectCounts = updates.defectCounts;
    if (updates.commitSha !== undefined) meta.commitSha = updates.commitSha;
    if (updates.branch !== undefined) meta.branch = updates.branch;
    if (updates.prNumber !== undefined) meta.prNumber = updates.prNumber;
    if (updates.deployMode !== undefined) meta.deployMode = updates.deployMode;
    if (updates.sourceId !== undefined) meta.sourceId = updates.sourceId;
    if (updates.inlineAssetBaseUrl !== undefined) meta.inlineAssetBaseUrl = updates.inlineAssetBaseUrl;
    if (updates.sourcePath !== undefined) meta.sourcePath = updates.sourcePath;
    if (updates.contentHash !== undefined) meta.contentHash = updates.contentHash;
    if (updates.publishedAt !== undefined) meta.publishedAt = updates.publishedAt;
    meta.updatedAt = new Date().toISOString();
  }

  /**
   * E6 匿名分享：为报告生成（或返回已有的）只读分享 token，返回更新后的元数据。
   * 已有 token 时幂等返回旧 token（不重复 mint）。报告不存在返回 null。
   */
  enableReportShare(id: string): AcceptanceReportMeta | null {
    const meta = this.getAcceptanceReport(id);
    if (!meta) return null;
    if (!meta.shareToken) {
      meta.shareToken = crypto.randomBytes(16).toString('hex');
      meta.updatedAt = new Date().toISOString();
      this.save(HINT_GLOBAL);
    }
    return meta;
  }

  /** E6：撤销报告的分享 token。返回更新后的元数据，或报告不存在时 null。 */
  disableReportShare(id: string): AcceptanceReportMeta | null {
    const meta = this.getAcceptanceReport(id);
    if (!meta) return null;
    if (meta.shareToken) {
      meta.shareToken = null;
      meta.updatedAt = new Date().toISOString();
      this.save(HINT_GLOBAL);
    }
    return meta;
  }

  /** 项目登记的自检端点清单（监控自发现的「插口」）。 */
  listMonitorEndpoints(projectId: string): string[] {
    return [...(this.getProject(projectId)?.monitorEndpoints || [])];
  }

  /**
   * 插上一个自检端点。幂等：同一个地址重复插不产生第二条。
   * 返回 false 表示项目不存在。
   */
  addMonitorEndpoint(projectId: string, url: string): boolean {
    if (!this.state.projects) return false;
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return false;
    const current = this.state.projects[idx];
    const list = [...(current.monitorEndpoints || [])];
    if (list.includes(url)) return true;
    list.push(url);
    this.state.projects[idx] = { ...current, monitorEndpoints: list, updatedAt: new Date().toISOString() };
    this.save();
    return true;
  }

  /**
   * 拔掉一个自检端点。它名下的自发现监控由下一轮对账清理——
   * 这里不顺手删：删监控是对账那一处的职责，两处都能删就会有两套判据。
   */
  removeMonitorEndpoint(projectId: string, url: string): boolean {
    if (!this.state.projects) return false;
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return false;
    const current = this.state.projects[idx];
    const list = (current.monitorEndpoints || []).filter((u) => u !== url);
    this.state.projects[idx] = { ...current, monitorEndpoints: list, updatedAt: new Date().toISOString() };
    this.save();
    return true;
  }

  /**
   * 开一个项目的公开状态页：生成（或幂等返回已有的）不可枚举 token。
   * 与报告分享同款，不重复 mint——重复 mint 会让上一条已经发出去的链接静默失效。
   */
  openProjectStatusPage(projectId: string): Project | undefined {
    if (!this.state.projects) return undefined;
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return undefined;
    const current = this.state.projects[idx];
    if (current.statusPageToken) return current;
    const next: Project = {
      ...current,
      statusPageToken: crypto.randomBytes(16).toString('hex'),
      statusPageOpenedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.state.projects[idx] = next;
    this.save();
    return next;
  }

  /** 关掉公开状态页：token 置空，已经发出去的链接当即 404。 */
  closeProjectStatusPage(projectId: string): Project | undefined {
    if (!this.state.projects) return undefined;
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return undefined;
    const current = this.state.projects[idx];
    if (!current.statusPageToken) return current;
    const next: Project = {
      ...current,
      statusPageToken: null,
      updatedAt: new Date().toISOString(),
    };
    this.state.projects[idx] = next;
    this.save();
    return next;
  }

  /**
   * 按公开状态页 token 反查项目（匿名 `/api/public/status/<token>` 用）。
   * 空串一律不命中——否则一个没带 token 的请求会匹配上所有没开公开页的项目。
   */
  getProjectByStatusPageToken(token: string): Project | undefined {
    const t = (token || '').trim();
    if (!t) return undefined;
    return (this.state.projects || []).find((p) => p.statusPageToken === t);
  }

  /** E6：按分享 token 反查报告（公开 `/r/<token>` 路由用）。空/未命中返回 undefined。 */
  getReportByShareToken(token: string): AcceptanceReportMeta | undefined {
    const t = (token || '').trim();
    if (!t) return undefined;
    return (this.state.acceptanceReports || []).find((r) => r.shareToken === t);
  }

  // ── WS3 MAP-KBTP peer-sync：节点 + 配对码 ──────────────────────────────

  /** 本 CDS 实例稳定 nodeId（首次调用时生成并持久化）。 */
  getOrCreatePeerSelfNodeId(): string {
    if (!this.state.peerSelfNodeId) {
      this.state.peerSelfNodeId = crypto.randomUUID().replace(/-/g, '');
      this.save();
    }
    return this.state.peerSelfNodeId;
  }

  /** 生成一次性配对码：返回明文（仅此一次）+ 记录（只存 hash）。ttlMs 默认 10 分钟。 */
  createPeerPairingCode(displayName?: string, ttlMs = 10 * 60 * 1000): { code: string; record: PeerPairingCode } {
    if (!this.state.peerPairingCodes) this.state.peerPairingCodes = [];
    const code = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();
    const record: PeerPairingCode = {
      id: crypto.randomUUID().replace(/-/g, ''),
      codeHash: crypto.createHash('sha256').update(code).digest('hex'),
      displayName,
      expiresAt: new Date(now + ttlMs).toISOString(),
      used: false,
      createdAt: new Date(now).toISOString(),
    };
    this.state.peerPairingCodes.push(record);
    this.save();
    return { code, record };
  }

  /** 校验并消费一次性配对码（未用、未过期）。成功返回 true 并标记已用。 */
  consumePeerPairingCode(code: string): boolean {
    const hash = crypto.createHash('sha256').update(code || '').digest('hex');
    const rec = (this.state.peerPairingCodes || []).find((c) => c.codeHash === hash);
    if (!rec || rec.used) return false;
    if (new Date(rec.expiresAt).getTime() < Date.now()) return false;
    rec.used = true;
    this.save();
    return true;
  }

  /** 新建/记录一个已配对对端节点。 */
  createPeerNode(input: {
    partnerNodeId: string;
    sharedSecret: string;
    partnerBaseUrl?: string;
    partnerDisplayName?: string;
  }): PeerNodeRecord {
    if (!this.state.peerNodes) this.state.peerNodes = [];
    const rec: PeerNodeRecord = {
      id: crypto.randomUUID().replace(/-/g, ''),
      partnerNodeId: input.partnerNodeId,
      sharedSecret: input.sharedSecret,
      partnerBaseUrl: input.partnerBaseUrl,
      partnerDisplayName: input.partnerDisplayName,
      createdAt: new Date().toISOString(),
    };
    this.state.peerNodes.push(rec);
    this.save();
    return rec;
  }

  /** 按对端 nodeId（X-Peer-Node）反查配对节点。 */
  getPeerNodeByPartnerId(partnerNodeId: string): PeerNodeRecord | undefined {
    return (this.state.peerNodes || []).find((n) => n.partnerNodeId === partnerNodeId);
  }

  /** 更新节点 lastUsedAt（审计）。 */
  touchPeerNode(id: string): void {
    const n = (this.state.peerNodes || []).find((x) => x.id === id);
    if (n) { n.lastUsedAt = new Date().toISOString(); this.save(); }
  }

  listPeerNodes(): PeerNodeRecord[] {
    return [...(this.state.peerNodes || [])];
  }

  deletePeerNode(id: string): boolean {
    const all = this.state.peerNodes || [];
    if (!all.some((n) => n.id === id)) return false;
    this.state.peerNodes = all.filter((n) => n.id !== id);
    this.save();
    return true;
  }

  /** Delete a report's metadata + content file. Returns true when removed. */
  deleteAcceptanceReport(id: string): boolean {
    const all = this.state.acceptanceReports || [];
    const meta = all.find((r) => r.id === id);
    if (!meta) return false;
    try {
      fs.unlinkSync(this.reportFilePath(meta));
    } catch {
      // Content file may already be gone — metadata removal still proceeds.
    }
    const orphanKey = meta.objectKey || null;
    this.state.acceptanceReports = all.filter((r) => r.id !== id);
    this.save(HINT_GLOBAL);
    if (orphanKey) {
      /*
       * 顺序是有讲究的：**先删元数据，再删对象**，而且删对象不阻塞。
       *
       * 反过来（先删对象）有一个窗口：save() 是写后即返回的（Mongo 后端排队写），
       * 对象已经没了而那次写盘失败或者进程退出，重启后元数据还在、还指着一个
       * 被删掉的键——这条报告从此永远打不开。反之，先删元数据就算删对象失败，
       * 也只是在桶里留一个没人引用的孤儿（占空间，不是数据丢失）。
       * 两者不对等，所以宁可留孤儿（Codex review 抓到）。
       *
       * 这和「改格式时不删旧对象」是同一条判断的两面：任何删除都排在
       * 元数据落定之后，桶里的孤儿统一等一次回收（判据见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md）。
       */
      void this.reportObjects.remove(orphanKey).catch((err) => {
        // eslint-disable-next-line no-console
        console.warn('[reports] 对象存储正文删除失败，已留下孤儿对象', { objectKey: orphanKey, error: String(err) });
      });
    }
    return true;
  }

  /**
   * Move a report into a folder (or out of any folder when folderId is null).
   * The folder must exist and share the report's project scope, otherwise the
   * assignment is rejected (returns null) to avoid cross-project leakage.
   */
  setReportFolder(reportId: string, folderId: string | null): AcceptanceReportMeta | null {
    const meta = this.getAcceptanceReport(reportId);
    if (!meta) return null;
    if (folderId) {
      const folder = (this.state.reportFolders || []).find((f) => f.id === folderId);
      if (!folder) return null;
      if ((folder.projectId || null) !== (meta.projectId || null)) return null;
      meta.folderId = folder.id;
    } else {
      meta.folderId = null;
    }
    meta.updatedAt = new Date().toISOString();
    this.save(HINT_GLOBAL);
    return meta;
  }

  /** List report folders for a project scope (null = global/CDS-self), sorted. */
  listReportFolders(projectId?: string | null): ReportFolder[] {
    const all = this.state.reportFolders || [];
    const filtered = projectId !== undefined
      ? all.filter((f) => (f.projectId || null) === (projectId || null))
      : all;
    return [...filtered].sort((a, b) =>
      a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : (a.createdAt < b.createdAt ? -1 : 1),
    );
  }

  getReportFolder(id: string): ReportFolder | undefined {
    return (this.state.reportFolders || []).find((f) => f.id === id);
  }

  createReportFolder(input: { name: string; projectId?: string | null; parentId?: string | null }): ReportFolder {
    if (!this.state.reportFolders) this.state.reportFolders = [];
    const scope = input.projectId ?? null;
    // 父文件夹必须存在且与子同属一个项目作用域，否则视为根级（防跨项目挂父）。
    const parent = input.parentId
      ? this.state.reportFolders.find((f) => f.id === input.parentId && (f.projectId || null) === scope)
      : undefined;
    const parentId = parent ? parent.id : null;
    const maxOrder = this.state.reportFolders
      .filter((f) => (f.projectId || null) === scope && (f.parentId || null) === parentId)
      .reduce((m, f) => Math.max(m, f.sortOrder), -1);
    const folder: ReportFolder = {
      id: crypto.randomUUID().replace(/-/g, ''),
      name: input.name,
      projectId: scope,
      parentId,
      sortOrder: maxOrder + 1,
      createdAt: new Date().toISOString(),
    };
    this.state.reportFolders.push(folder);
    this.save(HINT_GLOBAL);
    return folder;
  }

  /**
   * Find-or-create a nested folder chain under a project from a "/"-separated
   * path (e.g. "视觉创作/2026-06-22"). Each segment is matched case-sensitively
   * by name within its parent; missing segments are created. Returns the leaf
   * folder id, or null when the path is empty. This is how skills (cdscli /
   * visual-test) drop reports under「项目 = 根目录 → 技能自取子文件夹」without
   * needing to pre-create folders or know their ids.
   */
  findOrCreateFolderPath(projectId: string | null, path: string): string | null {
    const segments = path.split('/').map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) return null;
    if (!this.state.reportFolders) this.state.reportFolders = [];
    const scope = projectId ?? null;
    let parentId: string | null = null;
    let leafId: string | null = null;
    for (const name of segments) {
      const existing: ReportFolder | undefined = this.state.reportFolders.find(
        (f) => (f.projectId || null) === scope && (f.parentId || null) === parentId && f.name === name,
      );
      const folder: ReportFolder = existing ?? this.createReportFolder({ name, projectId: scope, parentId });
      parentId = folder.id;
      leafId = folder.id;
    }
    return leafId;
  }

  renameReportFolder(id: string, name: string): ReportFolder | null {
    const folder = this.getReportFolder(id);
    if (!folder) return null;
    folder.name = name;
    this.save(HINT_GLOBAL);
    return folder;
  }

  /**
   * Delete a folder. Reports inside it are NOT deleted — they are detached
   * (folderId reset to null) so content is never lost when a folder is removed.
   * Returns true when the folder existed.
   */
  deleteReportFolder(id: string): boolean {
    const all = this.state.reportFolders || [];
    const target = all.find((f) => f.id === id);
    if (!target) return false;
    // 直接报告改为「未归类」（内容不丢）。子文件夹上提一层到被删者的父级（不级联删除，
    // 避免误删一整棵子树），它们的报告原样保留。
    for (const r of this.state.acceptanceReports || []) {
      if (r.folderId === id) r.folderId = null;
    }
    for (const f of all) {
      if ((f.parentId || null) === id) f.parentId = target.parentId ?? null;
    }
    this.state.reportFolders = all.filter((f) => f.id !== id);
    this.save(HINT_GLOBAL);
    return true;
  }
}

function normalizeScheduledJobShape(job: ScheduledJob): ScheduledJob {
  if (Array.isArray(job.actions) && job.actions.length > 0) {
    return {
      ...job,
      target: job.target || job.actions[0],
    };
  }
  const legacyTarget = job.target;
  const actions: ScheduledJobAction[] = legacyTarget
    ? [{ ...legacyTarget, id: 'action_1', name: legacyTarget.type === 'http' ? '调用 HTTP 接口' : '执行命令脚本' }]
    : [];
  return {
    ...job,
    actions,
    target: legacyTarget || actions[0],
  };
}
