/**
 * MongoSplitStateBackingStore — PR_B.5 实现的多 collection 模式后端。
 *
 * 设计目标
 * --------
 * 单文档 `cds_state` 模式（MongoStateBackingStore）虽然简单，但所有项目
 * 共用一个文档 → 每次 save 写整份 state；未来按项目分库 / 异地双活时
 * 都得整体同步。本类把 hot 表拆成独立 collection，让"按项目区分"在 DB
 * 层就成立：
 *
 *   cds_projects        每个项目一个文档（_id = projectId）
 *   cds_branches        每个分支一个文档（_id = branchId, 含 projectId 索引字段）
 *   cds_global_state    剩余 root-level 字段（routingRules / customEnv / etc）
 *                       仍单文档存储 — 这部分量小，没必要每个再拆
 *   cds_self_update_history
 *                       CDS 自更新历史。steps/error 属日志类字段，必须从
 *                       global 单文档拆出，避免自更新重启前 flush 被超大
 *                       global document 拖失败。
 *
 * 接口契约保持同步：load() / save() / flush()，让 StateService 完全无感。
 *
 * Cache 策略
 * ----------
 * 同 MongoStateBackingStore：init() 拉一次全量 + 缓存内存；load() 同步返回
 * cache；save() 同步刷 cache + 异步链式 upsert。差异在 save 实现：
 * 把 state 拆成 (projects, branches, rest) 三块，分别 bulkWrite 到对应
 * collection，删除 cache 里不再存在的文档。
 *
 * 增量快照 + 序列化缓存（2026-07-21）
 * ----------------------------------
 * save() 可带 StateSaveHint 声明脏范围：同一 tick 内全部带 hint 时只克隆被
 * 点名的 kind/实体（部分快照），否则退化为全量快照。diff 侧不再保留整份
 * persistedCache state，改为按实体 id 缓存「上次落库时的 stableJson 字符串」，
 * 每次只 stringify 当前侧与缓存比较——全量 state 的两次 structuredClone 与
 * previous 侧 stringify 全部消失。详见类内 dirty/persistedJson 字段注释。
 *
 * 顺序保证
 * --------
 * 同一个项目按代次写入。各项目与共享状态独立排队，全量 flush 等待所有队列。
 *
 * Fallback
 * --------
 * init() 失败 → 调用方应回退到 JsonStateBackingStore。同 mongo-backing-store
 * 的 fallback 逻辑（见 index.ts）。
 */

import type { StoredAcceptanceTask } from '../../acceptance-types.js';
import type {
  CdsState,
  UserCredential,
  BranchEntry,
  ContainerLogArchiveEntry,
  DeploymentRun,
  PersistedDeploymentIntent,
  DeploymentRunEvent,
  DeploymentVersion,
  GithubWebhookDelivery,
  OperationLog,
  OperationLogContainerSnapshot,
  OperationLogEvent,
  Project,
  ProjectActivityLog,
  ReleaseRun,
  ScheduledJob,
  ScheduledJobRun,
  SelfUpdateRecord,
  ServiceDeployment,
  ServiceDeploymentLogEntry,
} from '../../types.js';
import type { StateBackingStore, StateDirtyKind, StateSaveHint } from './backing-store.js';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { pruneWebhookDeliveries } from '../../services/webhook-delivery-retention.js';
import { isSizeError, ProjectPartition, ProjectIds, ProjectWrites, mergeSlice, type EntitySlice } from './project-writes.js';
import { HistoryIntegrityError, StateHistory, type HistoryPlan, type HistoryPart } from './state-history.js';
import { ReleaseLogWindows, type ReleaseRunOverflow, type WindowProjection, type WindowPart } from './release-log-windows.js';
import { withReleaseLogWindow } from '../../services/release-log-buffer.js';
import { isReleaseRunInFlight, isSuccessfulReleaseRun } from '../../services/release-retention.js';
import { recordMainThreadBreakdown, recordMainThreadSection, timeMainThreadSection } from '../../services/main-thread-diagnostics.js';
import { recordFullSnapshot, recordSlowGlobalSnapshot, recordSlowProjectSnapshot, snapshotCallers,
  type FullSnapshotReason, type GlobalSnapshotTrace } from '../../services/experience-diagnostics.js';

/** Mongo 集合最小接口 — 与 mongo-backing-store 风格一致，便于单测。 */
export interface ISplitMongoCollection<TDoc extends { _id: string }> {
  findOne(filter: { _id: string }, options?: { readConcern: { level: 'majority' }; readPreference: 'primary'; maxTimeMS: number; timeoutMS?: number }): Promise<TDoc | null>;
  find(filter?: Record<string, unknown>): { toArray(): Promise<TDoc[]> };
  replaceOne(
    filter: { _id: string },
    doc: TDoc,
    options?: { upsert: boolean; writeConcern?: { w: 'majority'; j: boolean; wtimeoutMS?: number }; maxTimeMS?: number; timeoutMS?: number; ignoreUndefined?: boolean },
  ): Promise<unknown>;
  deleteOne(filter: { _id: string }): Promise<unknown>;
  bulkWrite(operations: Array<unknown>, options?: { ignoreUndefined: boolean }): Promise<unknown>;
  countDocuments(filter?: Record<string, unknown>): Promise<number>;
  createIndex?(spec: Record<string, 1 | -1>, options?: { name?: string }): Promise<unknown>;
}

export interface GlobalUpdate {
  $set: Record<string, unknown>;
  $unset?: Record<string, ''>;
}

export interface ProjectKeyStamp { id: string; hash: string; lastUsedAt: string }
class ProjectKeyUsageSnapshot {
  constructor(readonly stamp: ProjectKeyStamp) {}
}

export interface ISplitMongoHandle {
  capacityPage?: import('../../services/state-capacity.js').CapacityReader;
  /** 不新建项目或 Key。返回 false 表示存储中已无对应的有效记录。 */
  recordProjectKeyUse?(projectId: string, stamp: ProjectKeyStamp, updatedAt: string): Promise<boolean>;
  /** 单文档、禁止 upsert，必须返回旧版本是否匹配。未提供时沿用 replaceOne。 */
  updateGlobal?(filter: { _id: string; updatedAt: string }, update: GlobalUpdate): Promise<boolean>;
  connect(): Promise<void>;
  migrationAuthCollection?(): ISplitMongoCollection<HistoryPart>;
  historyPartsCollection?(): ISplitMongoCollection<HistoryPart>;
  releaseLogWindowsCollection?(): ISplitMongoCollection<WindowPart>;
  globalCollection(): ISplitMongoCollection<{ _id: string; state: GlobalRest; updatedAt: string }>;
  projectsCollection(): ISplitMongoCollection<{ _id: string; doc: Project; updatedAt: string }>;
  branchesCollection(): ISplitMongoCollection<{ _id: string; projectId: string; doc: BranchEntry; updatedAt: string }>;
  deploymentRunsCollection(): ISplitMongoCollection<{ _id: string; projectId: string; branchId: string; doc: DeploymentRun; executionIntent?: PersistedDeploymentIntent; updatedAt: string }>;
  deploymentVersionsCollection(): ISplitMongoCollection<{ _id: string; projectId: string; doc: DeploymentVersion; updatedAt: string }>;
  selfUpdateHistoryCollection(): ISplitMongoCollection<{ _id: string; ts: string; doc: SelfUpdateRecord; updatedAt: string }>;
  // 2026-07-09（debt.cds.state-json #1/#2）：webhook 投递与项目活动流从 global
  // 单文档拆独立 collection——消灭「每追加一条日志就重写整个 global doc」的写放大。
  webhookDeliveriesCollection(): ISplitMongoCollection<{ _id: string; receivedAt: string; doc: GithubWebhookDelivery; updatedAt: string }>;
  activityLogsCollection(): ISplitMongoCollection<{ _id: string; projectId: string; at: string; doc: ProjectActivityLog; updatedAt: string }>;
  // 每轮设计验收几百 KB，查一项改一条。放在 global 单文档里，几轮就顶满容量，且每查一项就重写全部历史。
  acceptanceTasksCollection(): ISplitMongoCollection<{ _id: string; projectId: string; doc: StoredAcceptanceTask; updatedAt: string }>;
  close(): Promise<void>;
  ping(): Promise<boolean>;
}

export const GLOBAL_DOC_ID = 'global';

/**
 * "rest of CdsState" — 不含 projects 与 branches 的所有 root-level 字段。
 * 拆出来作为类型，方便 mongo 文档 schema 推导。
 */
export type GlobalRest = Omit<CdsState, 'projects' | 'branches' | 'deploymentRuns' | 'deploymentVersions' | 'deploymentIntents'> & {
  /** Mongo-only references. Never part of the runtime state or its public export. */
  releaseRunOverflow?: ReleaseRunOverflow;
};

const MAX_LOGS_PER_BRANCH = 5;
const MAX_EVENTS_PER_OPERATION_LOG = 5;
const MAX_CONTAINER_ARCHIVES_PER_BRANCH = 3;
const MAX_ACTIVITY_LOGS_PER_PROJECT = 200;
// webhook 投递保留改走 pruneWebhookDeliveries（按分支保留，SSOT 在
// services/webhook-delivery-retention.ts）。历史上这里写死全局 200，比 state.ts 的
// 1000 还小，迁到 split 存储后把那次修复悄悄回退了，导致「main webhook 只剩 1 条」。
const MAX_SELF_UPDATE_HISTORY = 20;
const MAX_SELF_UPDATE_STEPS = 25;
const MAX_SERVICE_DEPLOYMENT_LOGS = 100;
const MAX_DEPLOYMENT_RUN_EVENTS = 500;
const MAX_EVENT_TEXT_BYTES = 4 * 1024;
const MAX_CONTAINER_SNAPSHOT_LOG_BYTES = 8 * 1024;
const MAX_CONTAINER_ARCHIVE_LOG_BYTES = 16 * 1024;
const MAX_SERVICE_DEPLOYMENT_LOG_BYTES = 4 * 1024;
const MAX_DEPLOYMENT_RUN_EVENT_BYTES = 8 * 1024;
const MAX_SELF_UPDATE_ERROR_BYTES = 8 * 1024;
const MAX_SELF_UPDATE_STEP_TEXT_BYTES = 2 * 1024;
const MAX_GLOBAL_REST_BYTES = 12 * 1024 * 1024;

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

// Keep the large body separate from the key list. An acknowledged positional
// update changes only the latter. Never take a shortcut from the live project,
// which may have been edited while the database was acknowledging a stamp.
class SerializedProject {
  private constructor(private readonly body: string, private readonly keys?: string) {}

  static from({ agentKeys, ...body }: Project): SerializedProject {
    return new SerializedProject(stableJson(body), agentKeys === undefined ? undefined : stableJson(agentKeys));
  }

  get length(): number { return this.body.length + (this.keys?.length ?? 0); }

  equals(previous: unknown): boolean {
    return previous instanceof SerializedProject && previous.keys === this.keys && previous.body === this.body;
  }

  stamped(stamp: ProjectKeyStamp): SerializedProject | '' {
    if (!this.keys) return '';
    const keys: Project['agentKeys'] = JSON.parse(this.keys);
    if (!Array.isArray(keys)) return '';
    const matches = keys.filter(k => k?.id === stamp.id && k.hash === stamp.hash && k.revokedAt == null);
    if (matches.length !== 1) return '';
    matches[0].lastUsedAt = stamp.lastUsedAt;
    return new SerializedProject(this.body, stableJson(keys));
  }
}

function trimBufferTailToUtf8(buffer: Buffer, maxBytes: number): string {
  let text = buffer.subarray(Math.max(0, buffer.length - maxBytes)).toString('utf8');
  while (Buffer.byteLength(text, 'utf8') > maxBytes) text = text.slice(1);
  return text;
}

function truncateTail(value: string | undefined, maxBytes: number): string | undefined {
  if (!value) return value;
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= maxBytes) return value;
  const prefix = `[cds persisted tail: original ${bytes} bytes]\n`;
  const tailBudget = Math.max(0, maxBytes - Buffer.byteLength(prefix, 'utf8'));
  // UTF-8 的字节数至少等于 UTF-16 码元数。多取一个码元，切片即使从
  // 代理对中间开始，也不会改变预算内的尾部字节或旧版的边界替换字符。
  const suffix = value.slice(-(tailBudget + 1));
  return `${prefix}${trimBufferTailToUtf8(Buffer.from(suffix), tailBudget)}`;
}

function sanitizeEvent(event: OperationLogEvent): OperationLogEvent {
  return {
    ...event,
    log: truncateTail(event.log, MAX_EVENT_TEXT_BYTES),
    chunk: truncateTail(event.chunk, MAX_EVENT_TEXT_BYTES),
  };
}

function sanitizeContainerSnapshot(snapshot: OperationLogContainerSnapshot): OperationLogContainerSnapshot {
  return {
    ...snapshot,
    logs: truncateTail(snapshot.logs, MAX_CONTAINER_SNAPSHOT_LOG_BYTES) || '',
  };
}

function sanitizeOperationLog(log: OperationLog): OperationLog {
  return {
    ...log,
    events: (log.events || []).slice(-MAX_EVENTS_PER_OPERATION_LOG).map(sanitizeEvent),
    containerLogSnapshots: (log.containerLogSnapshots || []).slice(-2).map(sanitizeContainerSnapshot),
  };
}

function sanitizeContainerArchive(entry: ContainerLogArchiveEntry): ContainerLogArchiveEntry {
  return {
    ...entry,
    logs: truncateTail(entry.logs, MAX_CONTAINER_ARCHIVE_LOG_BYTES) || '',
  };
}

function sanitizeServiceDeploymentLog(entry: ServiceDeploymentLogEntry): ServiceDeploymentLogEntry {
  return {
    ...entry,
    message: truncateTail(entry.message, MAX_SERVICE_DEPLOYMENT_LOG_BYTES) || '',
  };
}

function sanitizeServiceDeployment(deployment: ServiceDeployment): ServiceDeployment {
  return {
    ...deployment,
    logs: (deployment.logs || []).slice(-MAX_SERVICE_DEPLOYMENT_LOGS).map(sanitizeServiceDeploymentLog),
  };
}

function sanitizeDeploymentRunEvent(event: DeploymentRunEvent): DeploymentRunEvent {
  return {
    ...event,
    message: truncateTail(event.message, MAX_DEPLOYMENT_RUN_EVENT_BYTES) || '',
    evidenceRefs: event.evidenceRefs?.slice(0, 20),
  };
}

function sanitizeDeploymentRun(run: DeploymentRun): DeploymentRun {
  const events = (run.events || []).slice(-MAX_DEPLOYMENT_RUN_EVENTS).map(sanitizeDeploymentRunEvent);
  return {
    ...run,
    events,
    firstEventSeq: events[0]?.seq || run.seq,
  };
}

function sanitizeSelfUpdateRecord(record: SelfUpdateRecord): SelfUpdateRecord {
  return {
    ...record,
    error: truncateTail(record.error, MAX_SELF_UPDATE_ERROR_BYTES),
    steps: record.steps?.slice(-MAX_SELF_UPDATE_STEPS).map((step) => ({
      ...step,
      text: truncateTail(step.text, MAX_SELF_UPDATE_STEP_TEXT_BYTES) || '',
    })),
  };
}

/** 再怎么压缩也留下的成功记录数：线上这一版，加上能退回去的上一版。 */
const MIN_SUCCESSFUL_RELEASE_RUNS = 2;

/**
 * 全局文档压缩只收日志尾部，先保留每笔发布的终态、关联请求和回滚依据。
 * per-target 的业务保留策略由 StateService 在新增发布时执行，不能因其他项目
 * 的日志或定时任务变多就提前执行。不得修改内存里的实时流。
 */
function compactReleaseRuns(
  runs: Record<string, ReleaseRun> | undefined,
  limit: number,
  windows?: WindowProjection,
): Record<string, ReleaseRun> {
  return Object.fromEntries(Object.entries(runs || {}).map(([id, run]) => {
    const source = run.logs || [];
    // slice(-0) 等于 slice(0)，在预算最紧时反而会保留所有余下的日志。
    const logs = limit === 0 ? [] : source.slice(-limit).map((log) => ({
      ...log,
      message: truncateTail(log.message, MAX_SERVICE_DEPLOYMENT_LOG_BYTES) || '',
    }));
    const reduced = source.length > logs.length ? withReleaseLogWindow(run, logs) : { ...run, logs };
    return [id, windows ? windows.preserve(run, reduced) : reduced];
  }));
}

/** 去掉所有诊断日志后，账本本身仍超限才进入应急保留。 */
function essentialReleaseRuns(
  state: GlobalRest,
): Record<string, ReleaseRun> {
  const keep = new Set(Object.values(state.releaseBatches || {}).flatMap(batch => batch.targets.flatMap(row =>
    [row.previousReleaseId, row.runId, row.rollbackRunId, ...row.attempts.map(attempt => attempt.runId)]
      .filter((id): id is string => Boolean(id)))));
  const runs = state.releaseRuns || {};
  const newestFirst = Object.entries(runs).sort(([, a], [, b]) => b.startedAt.localeCompare(a.startedAt));
  const seen = new Map<string, { successes: number; failure: boolean }>();
  for (const [id, run] of newestFirst) {
    const target = JSON.stringify([run.projectId, run.targetId]);
    const count = seen.get(target) ?? { successes: 0, failure: false };
    seen.set(target, count);
    // 在途、每个目标的最近一次失败、当前版本和上个可回滚版本。
    if (isReleaseRunInFlight(run)) keep.add(id);
    else if (isSuccessfulReleaseRun(run)) {
      if (++count.successes <= MIN_SUCCESSFUL_RELEASE_RUNS) keep.add(id);
    } else if (!count.failure) {
      count.failure = true;
      keep.add(id);
    }
  }
  // 只扩展直接引用，与发布保留策略一致，避免沿 previousReleaseId 保存整条链。
  for (const id of [...keep]) {
    const run = runs[id];
    if (!run) continue;
    for (const linked of [run.previousReleaseId, run.rollbackTargetReleaseId, run.rollbackOf]) {
      if (linked) keep.add(linked);
    }
  }
  return Object.fromEntries(Object.entries(runs).filter(([id]) => keep.has(id)));
}

/**
 * 按任务公平地收运行史：每个任务最多留 `perJob` 条（各自最新的），现存任务排在
 * 已删除任务之前。与 state 层的保留策略同口径——那里保住的每任务历史，不该在
 * 落库这一步被全局排序抹掉。
 */
function takeFairScheduledRuns(
  runs: ScheduledJobRun[] | undefined,
  jobs: ScheduledJob[] | undefined,
  perJob: number,
): ScheduledJobRun[] {
  const all = runs || [];
  if (all.length === 0) return [];
  const byJob = new Map<string, ScheduledJobRun[]>();
  for (const run of [...all].sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt))) {
    const list = byJob.get(run.jobId);
    if (list) list.push(run);
    else byJob.set(run.jobId, [run]);
  }
  const liveIds = new Set((jobs || []).map((job) => job.id));
  const live: ScheduledJobRun[][] = [];
  const orphan: ScheduledJobRun[][] = [];
  for (const list of byJob.values()) (liveIds.has(list[0].jobId) ? live : orphan).push(list);
  // 再怎么压缩，现存任务也留下最近几次的结果（不带日志）。原来一路收到 0 条：文档里别的
  // 内容本来就超限时，每次重启都把全部运行记录清空，任务页只剩重启之后的那一两条。
  const floor = live.length > 0 ? Math.max(1, Math.min(MIN_RUNS_PER_LIVE_JOB, Math.floor(MAX_FLOOR_RUNS / live.length))) : 0;
  const take = (list: ScheduledJobRun[], min: number): ScheduledJobRun[] =>
    list.slice(0, Math.max(perJob, min)).map((run, index) => index < perJob ? run : leanScheduledRun(run));
  return [...live.flatMap((list) => take(list, floor)), ...orphan.flatMap((list) => take(list, 0))]
    .sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt));
}

const MIN_RUNS_PER_LIVE_JOB = 20;
const MAX_FLOOR_RUNS = 1000;

/** 只留结果：状态、时间、步骤和截短的原因。 */
function leanScheduledRun(run: ScheduledJobRun): ScheduledJobRun {
  const { log: _log, steps, error, ...rest } = run;
  return {
    ...rest,
    ...(error ? { error: error.slice(0, 300) } : {}),
    ...(steps ? { steps: steps.slice(0, 20).map(({ error: _error, ...step }) => step) } : {}),
  };
}

// 每档只保留前一档的尾部。按相反键序计算预算，超限即停，避免为无论如何
// 都会被丢弃的历史截取日志、分配 Buffer。只在本次同步快照内复用已处理的条目。
function historyTail<T>(record: Record<string, T>, sanitize: (value: T) => T) {
  const keys = Object.keys(record);
  const tail: [string, T][] = [];
  const fragments: string[] = [];
  const bytes = [0];
  function measure(limit: number, budget: number): number {
    const count = Math.min(limit, keys.length);
    while (tail.length < count) {
      const previous = bytes[tail.length];
      if (previous > budget) return Infinity;
      const key = keys[keys.length - tail.length - 1];
      const value = sanitize(record[key]);
      tail.push([key, value]);
      // 保留 JSON 键值转义和 undefined 省略规则，减掉外层 {}，非空项间补逗号。
      const json = JSON.stringify({ [key]: value });
      const item = Buffer.byteLength(json) - 2;
      fragments.push(json.slice(1, -1));
      bytes.push(previous + item + Number(previous > 0 && item > 0));
    }
    return bytes[count];
  }
  // 只有通过预算的档位才能落库。恢复输入顺序，保留数字键和 __proto__ 等自有属性。
  function materialize(limit: number, fields: GlobalFields, root: string): Record<string, T> {
    const count = Math.min(limit, keys.length);
    if (count > tail.length) throw new Error('Unmeasured history tail');
    // 只拼接 JSON.stringify 产生的完整键值片段。空片段表示省略的项，不计逗号。
    const pairs = fragments.slice(0, count).reverse().filter(Boolean);
    fields.set(root, '{' + pairs.join(',') + '}');
    return Object.fromEntries(tail.slice(0, count).reverse());
  }
  return { measure, materialize };
}

// 以整个根字段为比较和写入单位。数组顺序、嵌套键、授权数据等仍按原有 JSON 语义比较。
// 显式 undefined 和缺失的键需区分，后者才会生成 $unset。
type GlobalFields = Map<string, string | undefined>;

function encodeFields(source: object, fields: GlobalFields): number {
  let bytes = 2; // {}
  for (const [key, value] of Object.entries(source)) {
    const json = JSON.stringify(value);
    fields.set(key, json);
    if (json === undefined) continue;
    bytes += Number(bytes > 2) + Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(json);
  }
  return bytes;
}

// JSON 中一行普通消息的 UTF-8 字节数至少为其 UTF-16 码元数。
// 下界只能排除放不下的档位；候选档位仍按原始、转义后的完整 JSON 字节数判定。
function exceedsLogBudget(runs: GlobalRest['releaseRuns'], budget: number): boolean {
  for (const run of Object.values(runs || {})) {
    for (const log of run.logs || []) {
      if (typeof log?.message === 'string') budget -= log.message.length;
      if (budget < 0) return true;
    }
  }
  return false;
}

function compactGlobalRestToFit(restOfState: GlobalRest, fields: GlobalFields, windows?: WindowProjection, batches = restOfState.releaseBatches): GlobalRest {
  const projectionStarted = performance.now();
  let historyMs = 0;
  const logs = historyTail(restOfState.logs || {}, entries =>
    (entries || []).slice(-MAX_LOGS_PER_BRANCH).map(sanitizeOperationLog));
  const archives = historyTail(restOfState.containerLogArchives || {}, entries =>
    (entries || []).slice(-MAX_CONTAINER_ARCHIVES_PER_BRANCH).map(sanitizeContainerArchive));
  const deployments = historyTail(restOfState.serviceDeployments || {}, sanitizeServiceDeployment);
  const counters = [logs.measure, archives.measure, deployments.measure];
  historyMs += performance.now() - projectionStarted;
  // 在可能新增 releaseRuns 等字段前占位，保持既有的文档键序。原始三张表不改动。
  restOfState.logs = {};
  restOfState.containerLogArchives = {};
  restOfState.serviceDeployments = {};
  const finish = (limit: number): GlobalRest => {
    const started = performance.now();
    restOfState.logs = logs.materialize(limit, fields, 'logs');
    restOfState.containerLogArchives = archives.materialize(limit, fields, 'containerLogArchives');
    restOfState.serviceDeployments = deployments.materialize(limit, fields, 'serviceDeployments');
    // 每份快照各记一次。记录固定类别，不把分支、消息或自定义字段名交给诊断接口。
    const end = performance.now();
    historyMs += end - started;
    recordMainThreadBreakdown('state.snapshot.global.fixed', fixedMs, fixedBytes);
    recordMainThreadBreakdown('state.snapshot.global.history', historyMs);
    recordMainThreadBreakdown('state.snapshot.global.runs', Math.max(0, end - projectionStarted - fixedMs - historyMs));
    return restOfState;
  };
  // 先计入键和 {}，上方只累计括号内的字节。
  const fixed = { ...restOfState };
  delete fixed.releaseRuns;
  delete fixed.scheduledJobRuns;
  // 保留预算检查已经产生的 JSON，避免在克隆后再次编码数 MB 的相同内容。
  const fixedStarted = performance.now();
  const fixedBytes = encodeFields(fixed, fields);
  const fixedMs = performance.now() - fixedStarted;
  // 200/100/50/20 档的发布窗口相同。仅在本次同步投影内复用，下一次 save 必须重新检查。
  let releases: { runs: GlobalRest['releaseRuns']; bytes: number } | undefined;
  const fits = (limit = Infinity) => {
    let budget = MAX_GLOBAL_REST_BYTES - fixedBytes;
    const started = performance.now();
    for (const counter of counters) {
      budget -= counter(limit, budget);
      if (budget < 0) break;
    }
    historyMs += performance.now() - started;
    if (budget < 0) return false;
    if (!releases || releases.runs !== restOfState.releaseRuns) {
      if (exceedsLogBudget(restOfState.releaseRuns, budget)) return false;
      releases = {
        runs: restOfState.releaseRuns,
        bytes: encodeFields({ releaseRuns: restOfState.releaseRuns }, fields) - 2,
      };
    }
    // 固定部分至少包含三张历史表。每个非空字段去掉外层 {}，再补一个逗号。
    budget -= releases.bytes + Number(releases.bytes > 0);
    if (budget < 0) return false;
    const jobs = encodeFields({ scheduledJobRuns: restOfState.scheduledJobRuns }, fields) - 2;
    return jobs + Number(jobs > 0) <= budget;
  };
  if (fits()) return finish(Infinity);

  // These fields are diagnostic/history data. They must never make the
  // control-plane state unflushable; projects/branches already live in split
  // collections and stay intact.
  let previousLogLimit = Infinity;
  const retentionSteps = [200, 100, 50, 20, 10, 5, 0];
  for (const maxEntries of retentionSteps) {
    const logLimit = Math.max(1, Math.min(20, maxEntries));
    if (logLimit < previousLogLimit) {
      restOfState.releaseRuns = compactReleaseRuns(restOfState.releaseRuns, logLimit, windows);
      previousLogLimit = logLimit;
    }
    // 定时任务运行史同属「诊断/历史」，也整段嵌在 global 文档里。这道兜底此前对它
    // 视而不见——运行史一旦把文档顶过上限，compact 走完整条阶梯也压不下来，
    // global 文档就此写不进去，连分支/项目的后续变更一起丢（Codex #1471 P1）。
    // 收的口径必须和 state 层的两道闸一致：**按任务各留 N 条、现存任务优先**。
    // 全局按新旧砍会在落库这一刻把低频活任务的历史整段抹掉，而且抹掉就回不来了
    // （Codex #1471 P2）——同一个「第二道闸抵消第一道闸」的形状，这是第三次。
    restOfState.scheduledJobRuns = takeFairScheduledRuns(
      restOfState.scheduledJobRuns,
      restOfState.scheduledJobs,
      maxEntries,
    );
    if (fits(maxEntries)) return finish(maxEntries);
  }

  // 尽量保留每笔最后一行。连一行都放不下时，先试无日志账本。
  restOfState.releaseRuns = compactReleaseRuns(restOfState.releaseRuns, 0, windows);
  if (fits(0)) return finish(0);
  const inline = essentialReleaseRuns({ ...restOfState, releaseBatches: batches });
  windows?.spill(restOfState.releaseRuns, inline);
  restOfState.releaseRuns = inline;
  // 固定部分已超预算时最后一档也可能没有比较 runs。不得复用上一个档位。
  fields.set('releaseRuns', JSON.stringify(restOfState.releaseRuns));
  fields.set('scheduledJobRuns', JSON.stringify(restOfState.scheduledJobRuns));
  return finish(0);
}

function globalRestOf(state: CdsState, fields: GlobalFields, windows?: WindowProjection, batches = state.releaseBatches): GlobalRest {
  const restOfState: GlobalRest = { ...state } as CdsState;
  // A submitted state cannot supply Mongo pointers. An interrupted read can only
  // carry references forward from the store that opened the original document.
  if (windows) delete restOfState.releaseRunOverflow;
  delete (restOfState as Partial<CdsState>).projects;
  delete (restOfState as Partial<CdsState>).branches;
  delete (restOfState as Partial<CdsState>).deploymentRuns;
  delete (restOfState as Partial<CdsState>).deploymentIntents;
  delete (restOfState as Partial<CdsState>).deploymentVersions;
  // 2026-07-09（debt.cds.state-json #1/#2）：这两类日志字段已拆独立 collection
  // （cds_activity_logs / cds_webhook_deliveries），global doc 不再携带——追加一条
  // 日志不再重写整份 global 文档。
  delete (restOfState as Partial<CdsState>).activityLogs;
  delete (restOfState as Partial<CdsState>).githubWebhookDeliveries;
  delete (restOfState as Partial<CdsState>).selfUpdateHistory;
  delete (restOfState as Partial<CdsState>).acceptanceTasks;
  // executor.runningContainers 是运行期派生字段（executor-registry 每次心跳重算，
  // 读取处以 `?? branches.length` 兜底），绝不应进入持久化文档。broadcastState
  // （唯一的 onSave 监听器）会在 save() 之后同步把它重新戳到 live state 上；写入
  // 合并把 structuredClone 推迟到 tick 末，故这个戳会被快照捕获。在持久化投影里
  // 剥掉它：既杜绝瞬态 runtime 数据落库（修复 PR #871 Codex P2「Preserve
  // save-call snapshot before deferring writes」），也让 runningContainers 抖动
  // 不再触发全局文档写。新增 onSave 监听器一律不得 mutate 会被持久化的字段。
  if (state.executors) {
    restOfState.executors = Object.fromEntries(
      Object.entries(state.executors).map(([id, node]) => {
        if (node.runningContainers === undefined) return [id, node];
        const { runningContainers: _dropped, ...rest } = node;
        return [id, rest];
      }),
    ) as CdsState['executors'];
  }
  const rest = compactGlobalRestToFit(restOfState, fields, windows, batches);
  windows?.finish(rest.releaseRuns);
  if (windows?.overflow.size) {
    rest.releaseRunOverflow = Object.fromEntries(windows.overflow);
    fields.set('releaseRunOverflow', JSON.stringify(rest.releaseRunOverflow));
  }
  for (const key of ['releaseRuns', 'scheduledJobRuns'] as const) {
    if (!Object.hasOwn(rest, key)) fields.delete(key);
  }
  return rest;
}

/** cds_webhook_deliveries 的 _id — delivery.id 全局唯一（github delivery guid）。 */
function webhookDeliveryDocId(delivery: GithubWebhookDelivery): string {
  return String(delivery.id || '').replace(/[^a-zA-Z0-9._:-]+/g, '-').slice(0, 120) || 'unknown';
}

/**
 * cds_activity_logs 的复合 _id — log.id（`<projectId>:<seq>`）的 seq 是每项目
 * 递增但**非持久**（重启后可能从头计数），单用 log.id 会在重启后撞 _id。
 * 复合上 at 时间戳后实践上唯一。
 */
function activityLogDocId(projectId: string, log: ProjectActivityLog): string {
  const parts = [projectId, log.at || '', log.id || ''].map((part) =>
    String(part).replace(/[^a-zA-Z0-9._:-]+/g, '-').slice(0, 80),
  );
  return parts.join('__');
}

/** 重建 activityLogs 内存序：按时间升序，同一时刻按 log.id 里的 seq 升序。 */
function activityLogSortKey(log: ProjectActivityLog): [number, number] {
  const ts = Date.parse(log.at || '');
  const seq = Number.parseInt(String(log.id || '').split(':').pop() || '', 10);
  return [Number.isNaN(ts) ? 0 : ts, Number.isNaN(seq) ? 0 : seq];
}

function selfUpdateRecordId(record: SelfUpdateRecord, index: number): string {
  const parts = [
    record.ts || `idx-${index}`,
    record.branch || 'current',
    record.fromSha || 'none',
    record.toSha || 'none',
    record.trigger || 'manual',
    record.status || 'unknown',
  ].map((part) => String(part).replace(/[^a-zA-Z0-9._:-]+/g, '-').slice(0, 80));
  return parts.join('__');
}

/** save() hint 可以按实体 id 收窄的 kind（其余 kind 只支持 kind 级脏标记）。 */
const ENTITY_SCOPED_KINDS: ReadonlySet<StateDirtyKind> = new Set([
  'projects',
  'branches',
  'deploymentRuns',
  'deploymentVersions',
  'acceptanceTasks',
  'webhookDeliveries',
]);

/**
 * 部分快照里单个 kind 的切片。ids 是该 kind 此刻的**完整** id 集 —— 删除检测
 * 只需要 id 集不需要实体内容，所以哪怕 hint 只点名一个实体，同 kind 内的
 * prune/删除也能被正确落库。entities 只含本 tick 被点名克隆的实体。
 */
interface RunWithIntent { run: DeploymentRun; intent?: PersistedDeploymentIntent }

function runWithIntent(state: CdsState, id: string, run: DeploymentRun): RunWithIntent {
  return { run, intent: state.deploymentIntents?.[id] };
}

// 主线程诊断只报告固定类别与改动值字节数，绝不记录自定义字段名、项目、凭据或内容。
function globalPatchGroup(changed: string[]): string {
  if (changed.length !== 1) return 'multiple';
  switch (changed[0]) {
    case 'scheduledJobRuns': case 'scheduledJobs': return 'jobs';
    case 'uptimeMonitors': case 'monitorNotifications': case 'monitorSubscriptions': return 'monitors';
    case 'globalAgentKeys': case 'userCredentials': return 'access';
    case 'executors': return 'executors';
    case 'releaseRuns': case 'releaseBatches': case 'releaseRunOverflow': return 'releases';
    case 'logs': case 'containerLogArchives': case 'serviceDeployments': return 'history';
    default: return 'other';
  }
}

/** 仅拆分诊断中原本合并的历史表，不回显其他字段名。 */
function slowPatchGroup(path: string): string {
  switch (path) {
    case 'state.logs': return 'operation-logs';
    case 'state.containerLogArchives': return 'container-archives';
    case 'state.serviceDeployments': return 'service-deployments';
    case 'state.historyV1': return 'history-index';
    case 'state.principals': return 'access';
    default: return globalPatchGroup([path.slice('state.'.length)]);
  }
}

type GlobalSnapshot = { windows?: WindowProjection; history?: HistoryPlan } & (
  | { kind: 'replace'; state: GlobalRest; fields: GlobalFields }
  | { kind: 'patch'; expectedAt: string; update: GlobalUpdate; fields: GlobalFields; bytes: number; group: string });

function changedRoots(before: GlobalFields, after: GlobalFields): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    key => before.has(key) !== after.has(key) || before.get(key) !== after.get(key),
  );
}

type DeliverySnapshot = GithubWebhookDelivery[] | EntitySlice<GithubWebhookDelivery>;

/** 一次待落盘的写入。full 非空 = 全量快照路径，忽略所有切片字段。 */
interface PendingWrite {
  generation: number;
  initialBatch?: Promise<boolean>;
  full: CdsState | null;
  projects?: EntitySlice<Project | ProjectKeyUsageSnapshot>;
  branches?: EntitySlice<BranchEntry>;
  deploymentRuns?: EntitySlice<RunWithIntent>;
  deploymentVersions?: EntitySlice<DeploymentVersion>;
  selfUpdateHistory?: SelfUpdateRecord[];
  webhookDeliveries?: DeliverySnapshot;
  activityLogs?: Record<string, ProjectActivityLog[]>;
  activity?: EntitySlice<{ projectId: string; log: ProjectActivityLog }>;
  acceptanceTasks?: EntitySlice<StoredAcceptanceTask>;
  globalRest?: GlobalSnapshot;
}

/** 把 record 型 state 切片按脏 id 集克隆成 EntitySlice（dirtyIds=null 表示整 kind 克隆）。 */
function sliceEntities<T>(source: Record<string, T>, dirtyIds: Set<string> | null): EntitySlice<T> {
  const ids = new Set(Object.keys(source));
  const entities = new Map<string, T>();
  if (dirtyIds === null) {
    for (const [id, value] of Object.entries(source)) entities.set(id, structuredClone(value));
  } else {
    for (const id of dirtyIds) {
      const value = source[id];
      if (value !== undefined) entities.set(id, structuredClone(value));
    }
  }
  return { ids, entities };
}

/**
 * 合并两个部分快照（仅当写入在途、上一个 partial 还没被消费时发生）。
 * 实体切片：id 集取新值（删除检测要看最新全集），实体克隆做并集、新值覆盖旧值
 * —— 旧克隆里已被删除的实体会在 persist 时被「id 集为准」的守卫跳过。
 * 列表/global 切片整体以新值替换（它们本身就是整 kind 克隆）。
 */
function mergePendingPartials(target: PendingWrite, next: PendingWrite): PendingWrite {
  return {
    generation: next.generation,
    full: null,
    projects: mergeSlice(target.projects, next.projects),
    branches: mergeSlice(target.branches, next.branches),
    deploymentRuns: mergeSlice(target.deploymentRuns, next.deploymentRuns),
    deploymentVersions: mergeSlice(target.deploymentVersions, next.deploymentVersions),
    selfUpdateHistory: next.selfUpdateHistory ?? target.selfUpdateHistory,
    webhookDeliveries: next.webhookDeliveries ?? target.webhookDeliveries,
    activityLogs: next.activityLogs ?? target.activityLogs,
    activity: mergeSlice(target.activity, next.activity),
    acceptanceTasks: mergeSlice(target.acceptanceTasks, next.acceptanceTasks),
    globalRest: next.globalRest ?? target.globalRest,
  };
}

const acceptanceTaskEntries = (tasks: StoredAcceptanceTask[] | undefined) =>
  (tasks || []).map((task): [string, StoredAcceptanceTask] => [task.id, task]);

/** self-update 历史 → (docId, 已裁剪/清洗记录) 候选对，与落库口径一致。 */
function selfUpdateCandidates(list: SelfUpdateRecord[] | undefined): Array<[string, SelfUpdateRecord]> {
  return (list || [])
    .slice(-MAX_SELF_UPDATE_HISTORY)
    .map(sanitizeSelfUpdateRecord)
    .map((record, index): [string, SelfUpdateRecord] => [selfUpdateRecordId(record, index), record]);
}

/** webhook 投递 → (docId, 投递) 候选对（先过保留策略，与落库口径一致）。 */
function webhookDeliveryCandidates(list: GithubWebhookDelivery[] | undefined): Array<[string, GithubWebhookDelivery]> {
  return pruneWebhookDeliveries(list || []).map(
    (delivery): [string, GithubWebhookDelivery] => [webhookDeliveryDocId(delivery), delivery],
  );
}

/** 项目活动流 → (docId, {projectId, log}) 候选对（每项目 ring buffer 裁剪后）。 */
function activityLogCandidates(
  logs: Record<string, ProjectActivityLog[]> | undefined,
): Array<[string, { projectId: string; log: ProjectActivityLog }]> {
  const out: Array<[string, { projectId: string; log: ProjectActivityLog }]> = [];
  for (const [projectId, list] of Object.entries(logs || {})) {
    for (const log of (list || []).slice(-MAX_ACTIVITY_LOGS_PER_PROJECT)) {
      out.push([activityLogDocId(projectId, log), { projectId, log }]);
    }
  }
  return out;
}

export class MongoSplitStateBackingStore implements StateBackingStore {
  readonly kind = 'mongo-split' as const;
  private cache: CdsState | null = null;
  private initialized = false;
  private pendingWrite: PendingWrite | null = null;
  private writeInFlight = false;
  private writeGeneration = 0;
  private persistedGeneration = 0;
  private failedGeneration = 0;
  private lastWriteError: unknown = null;
  private unreportedSharedFailure = false;
  private oversizedGlobal?: { fields: GlobalFields; error: unknown };
  private flushWaiters: Array<{
    generation: number;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];
  private deploymentRunReceipts: Array<{
    id: string; projectId: string; generation: number; expected: string;
    resolve: () => void; reject: (err: unknown) => void;
  }> = [];
  // 内容 diff 缓存不证明多数持久确认；凭据还必须覆盖最后一次相关逻辑变更。
  private confirmedDeploymentRuns = new Map<string, { json: string; generation: number; epoch: number }>();
  private readonly rejectedRunPairs = new Map<string, string>();
  private readonly oversized = new Map<string, { json: string | SerializedProject; error: unknown }>();
  private deploymentRunDirtyGeneration = 0;
  private deploymentRunDirtyIds = new Map<string, number>();
  private deploymentRunConfirmationEpoch = 0;
  // 写入合并（2026-06-21 性能修复）：高频 save() 不再每次都同步
  // structuredClone(整个 state)。那是 CDS master 事件循环被部署日志/调和器
  // save 风暴堵死的根因——网页 524、就绪探测超时、容器被误判部署失败而清理，
  // 都源于此。普通保存只记最新 live 引用并按五秒窗口合并快照。
  // flush() 会强制立即快照，保证 delete/stop 等终止操作的持久化语义不变。
  //
  // 增量快照（2026-07-21 性能重构）：在写入合并之上再加两层，消除 O(state)
  // 全量成本（state 随部署历史增长到几十 MB 后，每 tick 一次全量 clone + 双侧
  // stringify 依然会轮番冻结事件循环）：
  //   1. 脏范围追踪 —— save() 可带 StateSaveHint；同一 tick 内所有 save 都带
  //      hint 时，takeSnapshot 只克隆被点名的 kind/实体（部分快照），不再
  //      structuredClone 整个 state。任何一次无 hint 的 save 让该 tick 退化为
  //      全量快照，保正确性。
  //   2. 序列化缓存 —— 按实体 id 缓存「上次落库时的 stableJson 字符串」，diff
  //      只 stringify 当前侧再与缓存字符串比较；persistedCache 整份 state 的
  //      第二次 structuredClone（旧 drainWrites 尾部）随之删除。
  private dirtyState: CdsState | null = null;
  // 最近一次 save/forceFullSave 传入的 live state 引用(与 dirtyState 不同,
  // takeSnapshot 后不清空)。写失败恢复路径用它就地重建全量快照,见 drainWrites catch。
  private liveStateRef: CdsState | null = null;
  private dirtyGeneration = 0;
  private dirtyAll = false;
  private dirtyAllCaller: string[] = [];
  private dirtyKinds = new Set<StateDirtyKind>();
  // 同一批次任意一笔普通全局写都优先于时间戳快路径，和调用顺序无关。
  private globalChange: StateSaveHint['globalChange'] = 'accessTimes';
  private globalWriter?: string[];
  private dirtyIds = new Map<StateDirtyKind, Set<string> | null>();
  // 同一批同一项目只要出现常规写入或另一把 Key，就必须保留完整项目快照。
  private usageOnly = new Map<string, string>();
  private projectWriters = new Map<string | undefined, string[]>();
  private snapshotScheduled = false;
  private snapshotTimer: NodeJS.Timeout | null = null;
  // 一次（可能部分成功的）写入失败后，被丢弃的 pending 内容无法靠后续 hint
  // 快照找回 —— 置位后下一次 takeSnapshot 强制全量，重新与序列化缓存对账。
  private needFullResync = false;
  // 序列化缓存本体：每实体一条「上次成功落库时的 stableJson」。bulkWrite 成功
  // 后才更新，失败时缓存仍反映 DB 真实内容，重试会重新 diff（崩溃一致性不变）。
  private persistedJson = {
    projects: new Map<string, SerializedProject | ''>(),
    branches: new Map<string, string>(),
    deploymentRuns: new Map<string, string>(),
    deploymentVersions: new Map<string, string>(),
    selfUpdateHistory: new Map<string, string>(),
    webhookDeliveries: new Map<string, string>(),
    activityLogs: new Map<string, string>(),
    acceptanceTasks: new Map<string, string>(),
  };
  private persistedGlobalFields: GlobalFields | null = null;
  // 启动时的缓存可能来自裁剪、补默认值、legacy 搬迁，不能代表 Mongo 原文。
  // 只有本进程成功写入过的完整投影才能作为增量基准。
  private confirmedGlobalAt: string | null = null;
  // init() 从 global doc 的 legacy 内嵌字段（selfUpdateHistory / 两类日志）回退读过
  // 数据时置位：下一次 persistSnapshot 必须强制重写 global doc 一次，把 legacy
  // 字段从 DB 里剥掉——否则 diff 看不到差异（两侧投影都已 delete 这些字段），
  // 陈旧的大日志会永远赖在 global 单文档里。
  private forceGlobalRewrite = false;
  // init() 从 global doc 读到还没搬家的验收记录：重写 global 之前必须先把它们写进独立 collection。
  private unsavedAcceptanceTasks = false;

  private readonly partition = {
    projects: new ProjectPartition<Project | ProjectKeyUsageSnapshot>(id => id),
    branches: new ProjectPartition<BranchEntry>((_, entry) => entry.projectId || 'default'),
    deploymentRuns: new ProjectPartition<RunWithIntent>((_, pair) => pair.run.projectId),
    deploymentVersions: new ProjectPartition<DeploymentVersion>((_, version) => version.projectId),
    activity: new ProjectPartition<{ projectId: string; log: ProjectActivityLog }>((_, entry) => entry.projectId),
    acceptanceTasks: new ProjectPartition<StoredAcceptanceTask>((_, task) => task.projectId),
  };

  private readonly writes = new ProjectWrites<PendingWrite>(
    async (id, pending, done) => {
      const waits = new Set<Promise<unknown>>();
      this.partition.branches.reserve(id, pending.branches, done, waits);
      this.partition.deploymentRuns.reserve(id, pending.deploymentRuns, done, waits);
      this.partition.deploymentVersions.reserve(id, pending.deploymentVersions, done, waits);
      this.partition.activity.reserve(id, pending.activity, done, waits);
      this.partition.acceptanceTasks.reserve(id, pending.acceptanceTasks, done, waits);
      if (waits.size) await Promise.all(waits);
      await this.persistProject(id, pending);
      this.onCapacityWrite?.('project/' + id, false);
    },
    mergePendingPartials,
    (id, pending, error) => {
      if (isSizeError(error)) this.onCapacityWrite?.('project/' + id, true);
      const failed = this.deploymentRunReceipts.filter(r => r.projectId === id && r.generation <= pending.generation);
      this.deploymentRunReceipts = this.deploymentRunReceipts.filter(r => !failed.includes(r));
      for (const receipt of failed) {
        // A failed admission cannot become a runnable intent on a background retry.
        if (pending.deploymentRuns?.entities.get(receipt.id)?.intent &&
          this.persistedJson.deploymentRuns.get(receipt.id) !== receipt.expected) {
          this.rejectedRunPairs.set(receipt.id, receipt.expected);
        }
        receipt.reject(error);
      }
      console.error('[state] project persistence failed, isolated for reconciliation');
    },
  );

  private windows?: ReleaseLogWindows;
  private history?: StateHistory;
  private readonly quarantined = new Set<string>();
  private readonly quarantineError = new HistoryIntegrityError('Project CDS history is unavailable; writes suspended');

  get quarantinedProjects(): readonly string[] { return [...this.quarantined]; }

  // Only a verified per-project integrity error may leave unrelated projects
  // serving. Shared IO, dependencies and all other startup failures stay fatal.
  async flushStartup() {
    try { await this.flush(); }
    catch (error) {
      if (error !== this.quarantineError) throw error;
      console.error('[state] project history integrity failure, affected projects paused:', this.quarantined.size);
    }
  }

  get capacityReader() { return this.handle.capacityPage?.bind(this.handle); }
  onHistoryCleanup?: (owner: string, deferred: boolean) => void;
  onCapacityWrite?: (scope: string, rejected: boolean) => void;

  constructor(private readonly handle: ISplitMongoHandle) {}

  private bootStages: ReadonlyArray<{ name: string; startedAt: number; endedAt: number }> = [];

  /** 只公布本次成功初始化的固定阶段与单调时钟，不携带记录、地址和异常。 */
  get startupStages() { return this.bootStages; }

  private async prepareIndexes(): Promise<void> {
    // 索引：cds_branches.projectId — per-project 查询是热路径。
    // createIndex 是 idempotent 安全 op，重复创建不会出错。
    try {
      await this.handle.branchesCollection().createIndex?.({ projectId: 1 }, { name: 'projectId_1' });
      await this.handle.deploymentRunsCollection().createIndex?.({ projectId: 1, branchId: 1 }, { name: 'projectId_1_branchId_1' });
      await this.handle.deploymentVersionsCollection().createIndex?.({ projectId: 1 }, { name: 'projectId_1' });
      await this.handle.selfUpdateHistoryCollection().createIndex?.({ ts: -1 }, { name: 'ts_-1' });
      // 2026-07-09 拆分出的两个日志 collection：按项目/时间的读路径索引。
      // 沿用本文件既有惯例（split store 自建自己的索引，idempotent），CDS 运维
      // 不依赖 DBA 手动执行；guide.platform.mongodb-indexes.md CDS 段仅作记录备查。
      await this.handle.activityLogsCollection().createIndex?.({ projectId: 1, at: -1 }, { name: 'projectId_1_at_-1' });
      await this.handle.webhookDeliveriesCollection().createIndex?.({ receivedAt: -1 }, { name: 'receivedAt_-1' });
      await this.handle.acceptanceTasksCollection().createIndex?.({ projectId: 1 }, { name: 'projectId_1' });
    } catch {
      // 如果 driver 不支持 createIndex 或权限不足，跳过 — 索引非功能必需。
    }
  }

  async init(onCustomEnv?: (env: GlobalRest['customEnv']) => void): Promise<void> {
    if (this.initialized) return;
    const stages: Array<{ name: string; startedAt: number; endedAt: number }> = [];
    const record = (name: string, startedAt: number) => {
      stages.push({ name, startedAt, endedAt: performance.now() });
    };
    const measure = async <T>(name: string, task: () => Promise<T>): Promise<T> => {
      const start = performance.now();
      const result = await task();
      record(name, start);
      return result;
    };
    await measure('mongo-connect', () => this.handle.connect());
    if (this.handle.historyPartsCollection && this.handle.migrationAuthCollection) {
      this.history = new StateHistory(this.handle.historyPartsCollection(), this.handle.migrationAuthCollection(),
        (owner, failed) => this.onHistoryCleanup?.(owner, failed));
    }
    if (this.handle.releaseLogWindowsCollection) {
      this.windows = new ReleaseLogWindows(this.handle.releaseLogWindowsCollection());
    }

    // 冷启动读取没有依赖查询索引。保留串行建索引的上限，与整批读取重叠。
    // 每条命令仍由 Mongo 驱动限定时长。同步抛错也转成 promise，避免留下无人接收的查询。
    const pending = [
      measure('mongo-global', () => this.handle.globalCollection().findOne({ _id: GLOBAL_DOC_ID }))
        .then(doc => {
          // 仅用已落盘的配置启动独立预读。全空库须先决定是否迁移，不能猜目录。
          if (doc?.state) onCustomEnv?.(doc.state.customEnv);
          return doc;
        }),
      measure('mongo-projects', () => this.handle.projectsCollection().find().toArray()),
      measure('mongo-branches', () => this.handle.branchesCollection().find().toArray()),
      measure('mongo-runs', () => this.handle.deploymentRunsCollection().find().toArray()),
      measure('mongo-versions', () => this.handle.deploymentVersionsCollection().find().toArray()),
      measure('mongo-updates', () => this.handle.selfUpdateHistoryCollection().find().toArray()),
      measure('mongo-deliveries', () => this.handle.webhookDeliveriesCollection().find().toArray()),
      measure('mongo-activity', () => this.handle.activityLogsCollection().find().toArray()),
      measure('mongo-tasks', () => this.handle.acceptanceTasksCollection().find().toArray()),
      measure('mongo-indexes', () => this.prepareIndexes()),
      measure('mongo-import', async () => this.history?.checkImport()),
    ] as const;
    const [
      globalDoc,
      projectDocs,
      branchDocs,
      deploymentRunDocs,
      deploymentVersionDocs,
      selfUpdateDocs,
      deliveryDocs,
      activityDocs,
      acceptanceTaskDocs,
    ] = await Promise.all(pending).catch(async (error: unknown) => {
      // 显式等待同批请求收尾，避免上一批尚未结束时启动下一批重试。
      await Promise.allSettled(pending);
      throw error;
    });
    const rebuildStarted = performance.now();

    if (
      !globalDoc &&
      projectDocs.length === 0 &&
      branchDocs.length === 0 &&
      deploymentRunDocs.length === 0 &&
      deploymentVersionDocs.length === 0 &&
      selfUpdateDocs.length === 0 &&
      deliveryDocs.length === 0 &&
      activityDocs.length === 0 &&
      acceptanceTaskDocs.length === 0
    ) {
      // 全空 — fresh mongo, 让 StateService 走 emptyState + 跑 migration。
      this.cache = null;
    } else {
      // 重建 CdsState：global doc 提供主体，projects/branches 从 collection 拼回。
      const restOfState: GlobalRest = globalDoc
        ? globalDoc.state
        : ({} as GlobalRest);

      const branches: Record<string, BranchEntry> = {};
      for (const bd of branchDocs) branches[bd.doc.id] = bd.doc;
      const splitSelfUpdateHistory = selfUpdateDocs
        .map((doc) => doc.doc)
        .sort((a, b) => Date.parse(a.ts || '') - Date.parse(b.ts || ''))
        .filter(Boolean);
      const legacySelfUpdateHistory = restOfState.selfUpdateHistory || [];

      // webhook 投递 / 活动流：优先读独立 collection；空则回退 global doc 里的
      // legacy 字段（升级首启零迁移——首次落盘即写入新 collection 并从 global 剥离）。
      const splitDeliveries = deliveryDocs
        .map((doc) => doc.doc)
        .filter(Boolean)
        .sort((a, b) => {
          const diff = Date.parse(a.receivedAt || '') - Date.parse(b.receivedAt || '');
          return diff !== 0 ? diff : String(a.id).localeCompare(String(b.id));
        });
      const legacyDeliveries = restOfState.githubWebhookDeliveries || [];

      // The collection may contain an interrupted insert-before-delete batch.
      // Include every physical id in the cache and trim only after sorting.
      const savedActivity = new Map(activityDocs.filter(d => d.doc)
        .map(d => [d._id, { projectId: d.projectId, log: d.doc }] as const));
      const mergedActivity = new Map<string, { projectId: string; log: ProjectActivityLog }>();
      for (const [projectId, rows] of Object.entries(restOfState.activityLogs ?? {})) {
        for (const log of rows) mergedActivity.set(activityLogDocId(projectId, log), { projectId, log });
      }
      for (const entry of savedActivity.values()) mergedActivity.set(activityLogDocId(entry.projectId, entry.log), entry);
      const activityLogs: Record<string, ProjectActivityLog[]> = Object.create(null);
      for (const { projectId, log } of mergedActivity.values()) (activityLogs[projectId] ??= []).push(log);
      for (const logs of Object.values(activityLogs)) {
        logs.sort((a, b) => {
          const [ta, sa] = activityLogSortKey(a);
          const [tb, sb] = activityLogSortKey(b);
          return ta !== tb ? ta - tb : sa - sb;
        });
        if (logs.length > MAX_ACTIVITY_LOGS_PER_PROJECT) logs.splice(0, logs.length - MAX_ACTIVITY_LOGS_PER_PROJECT);
      }

      if (
        restOfState.selfUpdateHistory !== undefined ||
        restOfState.githubWebhookDeliveries !== undefined ||
        restOfState.activityLogs !== undefined ||
        restOfState.acceptanceTasks !== undefined
      ) {
        this.forceGlobalRewrite = true;
      }

      // 独立 collection 里有的以它为准；global 里剩下的是升级前的记录，或回退到旧版本期间新建的，
      // 按编号并进来，首次落盘时搬家。
      const splitTasks = new Map(acceptanceTaskDocs.filter((record) => record.doc).map((record) => [record.doc.id, record.doc]));
      const legacyTasks = (restOfState.acceptanceTasks || []).filter((task) => !splitTasks.has(task.id));
      const acceptanceTasks = [...splitTasks.values(), ...legacyTasks]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      this.unsavedAcceptanceTasks = legacyTasks.length > 0;

      const rebuilt = {
        ...restOfState,
        selfUpdateHistory: (splitSelfUpdateHistory.length > 0 ? splitSelfUpdateHistory : legacySelfUpdateHistory)
          .slice(-MAX_SELF_UPDATE_HISTORY)
          .map(sanitizeSelfUpdateRecord),
        githubWebhookDeliveries: pruneWebhookDeliveries(
          splitDeliveries.length > 0 ? splitDeliveries : legacyDeliveries,
        ),
        activityLogs: Object.fromEntries(
          Object.entries(activityLogs).map(
            ([projectId, logs]) => [projectId, (logs || []).slice(-MAX_ACTIVITY_LOGS_PER_PROJECT)],
          ),
        ),
        projects: projectDocs.map((pd) => ({ ...pd.doc })),
        branches,
        deploymentRuns: Object.fromEntries(deploymentRunDocs.map((record) => [record.doc.id, sanitizeDeploymentRun(record.doc)])),
        deploymentIntents: Object.fromEntries(deploymentRunDocs.filter((record) => record.executionIntent).map((record) => [record.doc.id, record.executionIntent!])),
        deploymentVersions: Object.fromEntries(deploymentVersionDocs.map((record) => [record.doc.id, record.doc])),
        ...(acceptanceTasks.length > 0 || restOfState.acceptanceTasks ? { acceptanceTasks } : {}),
      } as CdsState;
      record('mongo-rebuild', rebuildStarted);
      const cacheStarted = performance.now();

      // 序列化缓存必须表示「split collection 里现在真的有什么」。legacy 回退
      // 读进内存的数据尚未写入 split collection——对应 kind 的缓存保持为空，
      // 首次持久化的 diff 才会把 legacy 数据 upsert 搬家，而不是「diff 无变化 +
      // global 被剥离」造成迁移丢数据。
      this.rebuildSerializedCaches(rebuilt, {
        includeSelfUpdate: splitSelfUpdateHistory.length > 0,
        includeDeliveries: splitDeliveries.length > 0,
        savedActivity,
        savedAcceptanceTasks: splitTasks,
      });
      record('mongo-serialized-cache', cacheStarted);
      if (this.history) {
        const history = this.history;
        await measure('mongo-global-history', () => history.reopen(rebuilt));
        this.quarantined.clear();
        await measure('mongo-project-history', () => history.reopenProjects(rebuilt.projects ?? [], project => {
          this.quarantined.add(project.id);
          history.hideReferences(project);
          project.paused = true;
        }));
      }
      // Project the exact on-disk suffix before replacing it with the verified window in memory.
      const overflow = (rebuilt as GlobalRest).releaseRunOverflow;
      if (this.windows && (rebuilt.releaseRuns || overflow)) {
        const windowStarted = performance.now();
        delete (rebuilt as GlobalRest).releaseRunOverflow;
        rebuilt.releaseRuns = await this.windows.reopen(rebuilt.releaseRuns, overflow);
        record('mongo-release-windows', windowStarted);
      }
      // A rejected history/window read must never expose an unverified partial state via load().
      this.cache = rebuilt;
    }
    this.bootStages = stages;
    this.initialized = true;
  }

  /**
   * 用给定 state 重建序列化缓存（init / forceFullSave 之后调用）。
   * 各 kind 的字符串口径与持久化路径完全一致（同一 sanitize/裁剪 + stableJson），
   * 保证后续 diff 的字符串比较不产生假差异。
   */
  private rebuildSerializedCaches(
    state: CdsState,
    opts: { includeSelfUpdate: boolean; includeDeliveries: boolean; savedActivity?: Map<string, { projectId: string; log: ProjectActivityLog }>; savedAcceptanceTasks?: ReadonlyMap<string, StoredAcceptanceTask>; storedFields?: GlobalFields | null },
  ): void {
    this.partition.projects.reset((state.projects ?? []).map(p => [p.id, p]));
    this.partition.branches.reset(Object.entries(state.branches ?? {}));
    this.partition.deploymentRuns.reset(Object.entries(state.deploymentRuns ?? {}).map(([id, run]) => [id, { run }]));
    this.partition.deploymentVersions.reset(Object.entries(state.deploymentVersions ?? {}));
    const activity = opts.savedActivity ?? new Map(activityLogCandidates(state.activityLogs));
    this.partition.activity.reset(activity);
    this.partition.acceptanceTasks.reset(opts.savedAcceptanceTasks ?? acceptanceTaskEntries(state.acceptanceTasks));
    this.persistedJson.projects = new Map(
      (state.projects || []).map((project): [string, SerializedProject] => [project.id, SerializedProject.from(project)]),
    );
    this.persistedJson.branches = new Map(
      Object.values(state.branches || {}).map((branch): [string, string] => [branch.id, stableJson(branch)]),
    );
    this.persistedJson.deploymentRuns = new Map(
      Object.entries(state.deploymentRuns || {}).map(
        ([id, run]): [string, string] => [id, stableJson({ run: sanitizeDeploymentRun(run), intent: state.deploymentIntents?.[id] })],
      ),
    );
    this.persistedJson.deploymentVersions = new Map(
      Object.entries(state.deploymentVersions || {}).map(
        ([id, version]): [string, string] => [id, stableJson(version)],
      ),
    );
    this.persistedJson.selfUpdateHistory = opts.includeSelfUpdate
      ? new Map(selfUpdateCandidates(state.selfUpdateHistory).map(
          ([id, record]): [string, string] => [id, stableJson(record)],
        ))
      : new Map();
    this.persistedJson.webhookDeliveries = opts.includeDeliveries
      ? new Map(webhookDeliveryCandidates(state.githubWebhookDeliveries).map(
          ([id, delivery]): [string, string] => [id, stableJson(delivery)],
        ))
      : new Map();
    this.persistedJson.activityLogs = new Map([...activity].map(([id, entry]) => [id, stableJson(entry.log)]));
    this.persistedJson.acceptanceTasks = new Map(
      [...(opts.savedAcceptanceTasks ?? new Map(acceptanceTaskEntries(state.acceptanceTasks)))].map(([id, task]): [string, string] => [id, stableJson(task)]),
    );
    this.confirmedGlobalAt = null;
    this.persistedGlobalFields = opts.storedFields ?? new Map();
    if (!opts.storedFields) globalRestOf(state, this.persistedGlobalFields);
  }

  load(): CdsState | null {
    this.liveStateRef = this.cache;
    return this.cache;
  }

  save(state: CdsState, hints?: StateSaveHint[]): void {
    // load() 立即看到最新（引用，不克隆——克隆推迟到本 tick 末的 takeSnapshot）。
    this.cache = state;
    // 记最新 live 引用 + 逻辑代次；批次窗口内多次 save 只克隆最新态一次。
    this.dirtyState = state;
    this.liveStateRef = state;
    this.dirtyGeneration = ++this.writeGeneration;
    if (!hints?.length || hints.some((hint) => hint.kind === 'deploymentRuns' && !hint.id)) {
      this.deploymentRunDirtyGeneration = this.dirtyGeneration;
    } else {
      for (const hint of hints) {
        if (hint.kind === 'deploymentRuns' && hint.id) this.deploymentRunDirtyIds.set(hint.id, this.dirtyGeneration);
      }
    }
    if (!hints || hints.length === 0) {
      // 无 hint = 调用方没有（或无法）声明改动范围 → 本 tick 退化为全量快照。
      if (!this.dirtyAll) this.dirtyAllCaller = snapshotCallers(new Error().stack);
      this.dirtyAll = true;
    } else if (!this.dirtyAll) {
      for (const hint of hints) this.noteHint(hint);
    }
    this.scheduleSnapshot();
  }

  /**
   * Mongo 写入在途时只保留最新 live 引用和 dirty 范围，不再生成新的快照。
   *
   * 旧实现虽然能合并同一 tick 的 save()，但异步 bulkWrite 尚未完成时，后续每个
   * tick 仍会 structuredClone 整个 state，再用新快照覆盖 pendingWrite。部署日志
   * 持续追加时，这会让 master 在一次真正落盘之间白做几十次全量克隆和 stringify，
   * 最终把 HTTP 事件循环拖到数秒延迟。写完后由 drainWrites.finally 只补拍最新态。
   */
  private scheduleSnapshot(): void {
    if (this.snapshotScheduled || this.writeInFlight || !this.dirtyState) return;
    this.snapshotScheduled = true;
    // 部署输出跨多个 tick 到达；只合并同一 tick 仍会不断克隆整个状态。
    // 第一条脏变更起最多等待 5 秒，不被后续日志重置；内存和 SSE 仍即时更新。
    // 明确要求持久化的操作走 flush()，绕过此窗口立即快照。
    this.snapshotTimer = setTimeout(() => this.takeSnapshot(), 5_000);
    this.snapshotTimer.unref?.();
  }

  /** 累积一条脏范围声明（实体级 kind 支持按 id 收窄，重复声明自动并集）。 */
  private noteHint(hint: StateSaveHint): void {
    this.dirtyKinds.add(hint.kind);
    if (hint.kind === 'global' && this.globalChange && hint.globalChange !== 'accessTimes') {
      this.globalChange = hint.globalChange === 'runtime' ? 'runtime' : undefined;
      // 仅记录首个要求重算历史的普通全局写。访问续期和运行记录都不取栈。
      if (!this.globalChange) this.globalWriter = snapshotCallers(new Error().stack);
    }
    if (!ENTITY_SCOPED_KINDS.has(hint.kind)) return;
    const existing = this.dirtyIds.get(hint.kind);
    if (existing === null) return; // 已整 kind 脏
    if (hint.kind === 'projects' && !hint.projectKeyUsed && !this.projectWriters.has(hint.id)) {
      this.projectWriters.set(hint.id, snapshotCallers(new Error().stack));
    }
    if (!hint.id) {
      this.dirtyIds.set(hint.kind, null);
      return;
    }
    if (hint.kind === 'projects') {
      if (hint.projectKeyUsed && !existing?.has(hint.id)) this.usageOnly.set(hint.id, hint.projectKeyUsed);
      else if (this.usageOnly.get(hint.id) !== hint.projectKeyUsed) this.usageOnly.delete(hint.id);
    }
    if (existing) existing.add(hint.id);
    else this.dirtyIds.set(hint.kind, new Set([hint.id]));
  }

  /**
   * 把当前 dirty 的 live state 固化成不可变待写内容并入写队列。
   * 异步写盘期间 live state 仍会被业务代码 mutate，故写入必须基于此刻的克隆：
   * 全量路径克隆整个 state；hint 路径只克隆被点名的 kind/实体（部分快照）。
   */
  private takeSnapshot(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.snapshotScheduled = false;
    const live = this.dirtyState;
    if (!live) return;
    const generation = this.dirtyGeneration;
    this.dirtyState = null;
    // 队列里若还挂着一个全量快照（写入被慢 IO 拖住时可能发生），部分快照无法
    // 与它合并出正确语义 —— 直接升级为新的全量快照整体替换（live ⊇ 一切 pending）。
    const fullReason = this.needFullResync ? 'write-recovery'
      : this.dirtyAll ? 'unscoped-save' : this.pendingWrite?.full != null ? 'pending-full' : null;
    const caller = this.dirtyAllCaller;
    this.dirtyAllCaller = [];
    const kinds = this.dirtyKinds;
    const globalChange = kinds.has('global') ? this.globalChange : undefined;
    const globalWriter = this.globalWriter;
    this.globalWriter = undefined;
    this.globalChange = 'accessTimes';
    const idMap = this.dirtyIds;
    const usageOnly = this.usageOnly;
    const writers = this.projectWriters;
    this.usageOnly = new Map();
    this.projectWriters = new Map();
    this.dirtyAll = false;
    this.dirtyKinds = new Set();
    this.dirtyIds = new Map();
    if (fullReason) {
      this.deploymentRunDirtyGeneration = Math.max(this.deploymentRunDirtyGeneration, generation);
      this.deploymentRunDirtyIds.clear();
      this.needFullResync = false;
      const snapshot = this.cloneFullState(live, fullReason, caller);
      this.cache = snapshot;
      this.pendingWrite = { generation, full: snapshot };
      this.dispatchProjects(this.pendingWrite);
    } else {
      const partial = timeMainThreadSection('state.snapshot.partial-clone', () =>
        this.buildPartial(live, kinds, idMap, generation, usageOnly, writers, globalChange, globalWriter));
      this.dispatchProjects(partial);
      this.pendingWrite = this.pendingWrite
        ? mergePendingPartials(this.pendingWrite, partial)
        : partial;
    }
    this.drainWrites();
  }

  private cloneFullState(state: CdsState, reason: FullSnapshotReason, caller: string[] = []): CdsState {
    const started = performance.now();
    const snapshot = timeMainThreadSection('state.snapshot.full-clone', () => structuredClone(state));
    recordFullSnapshot(reason, performance.now() - started, caller);
    return snapshot;
  }

  /** 按脏范围构建部分快照：只克隆被点名的 kind/实体，id 集用于删除检测。 */
  private buildPartial(
    live: CdsState,
    kinds: Set<StateDirtyKind>,
    idMap: Map<StateDirtyKind, Set<string> | null>,
    generation: number,
    usageOnly: Map<string, string>,
    writers: Map<string | undefined, string[]>,
    globalChange: StateSaveHint['globalChange'],
    globalWriter: string[] | undefined,
  ): PendingWrite {
    const pending: PendingWrite = { generation, full: null };
    // init 从 legacy 内嵌字段回退读过数据时必须尽快重写 global doc 剥离 legacy
    // 字段——哪怕后续 save 全是非 global 的 hint。
    if (this.forceGlobalRewrite) {
      // 首次保存也可能只改一个分支。在清理旧 global 之前，先持久化从它恢复的记录。
      kinds.add('selfUpdateHistory');
      kinds.add('webhookDeliveries');
      kinds.add('activityLogs');
      kinds.add('global');
    }
    if (this.unsavedAcceptanceTasks && kinds.has('global')) { kinds.add('acceptanceTasks'); idMap.set('acceptanceTasks', null); }
    for (const kind of kinds) {
      const started = performance.now();
      const dirtyIds = idMap.get(kind) ?? null;
      switch (kind) {
        case 'projects': {
          const projects = new Map((live.projects || []).map(project => [project.id, project]));
          const entities = new Map<string, Project | ProjectKeyUsageSnapshot>();
          for (const id of dirtyIds ?? projects.keys()) {
            const project = projects.get(id);
            if (!project) continue;
            const keyId = dirtyIds && usageOnly.get(id);
            // 若前一份排队的修改尚未落库，使用时间不能盖掉设置更新、签发或另一把 Key 的使用记录。
            const key = keyId && this.handle.recordProjectKeyUse && this.persistedJson.projects.has(id)
              && !this.writes.busy(id) && project.agentKeys?.find(k => k.id === keyId);
            if (key && key.lastUsedAt && key.hash && !key.revokedAt) {
              entities.set(id, new ProjectKeyUsageSnapshot({ id: key.id, hash: key.hash, lastUsedAt: key.lastUsedAt }));
            } else {
              const start = performance.now();
              entities.set(id, structuredClone(project));
              recordSlowProjectSnapshot(performance.now() - start, writers.get(id) ?? writers.get(undefined) ?? []);
            }
          }
          pending.projects = { ids: new Set(projects.keys()), entities };
          break;
        }
        case 'branches':
          pending.branches = sliceEntities(live.branches || {}, dirtyIds);
          break;
        case 'deploymentRuns':
          pending.deploymentRuns = {
            ids: new Set(Object.keys(live.deploymentRuns || {})),
            entities: new Map((dirtyIds === null ? Object.keys(live.deploymentRuns || {}) : [...dirtyIds])
              .filter((id) => {
                if (live.deploymentRuns?.[id]) return true;
                this.confirmedDeploymentRuns.delete(id);
                this.deploymentRunDirtyIds.delete(id);
                return false;
              })
              .map((id) => [id, structuredClone(runWithIntent(live, id, live.deploymentRuns![id]))])),
          };
          break;
        case 'deploymentVersions':
          pending.deploymentVersions = sliceEntities(live.deploymentVersions || {}, dirtyIds);
          break;
        case 'selfUpdateHistory':
          pending.selfUpdateHistory = structuredClone(live.selfUpdateHistory || []);
          break;
        case 'webhookDeliveries':
          pending.webhookDeliveries = this.snapshotDeliveries(live.githubWebhookDeliveries || [], dirtyIds);
          break;
        case 'activityLogs':
          pending.activityLogs = structuredClone(live.activityLogs || {});
          break;
        case 'acceptanceTasks':
          pending.acceptanceTasks = sliceEntities(Object.fromEntries(acceptanceTaskEntries(live.acceptanceTasks)), dirtyIds);
          break;
        case 'global': {
          const trace: GlobalSnapshotTrace = {
            scope: globalChange ?? (globalWriter ? 'general' : 'implicit'),
            projection: 'rebuild', caller: globalWriter ?? [],
          };
          const snapshot = this.snapshotGlobal(live, 'partial', globalChange, trace);
          pending.globalRest = snapshot;
          const elapsed = performance.now() - started;
          if (elapsed >= 50) {
            // 仅记录固定分类，不传递原始键名或值。合批时分别列出涉及的类别。
            const paths = snapshot?.kind === 'patch'
              ? [...Object.keys(snapshot.update.$set), ...Object.keys(snapshot.update.$unset ?? {})] : [];
            const groups = new Set(paths.map(slowPatchGroup));
            recordSlowGlobalSnapshot(trace, elapsed, snapshot?.kind ?? 'unchanged', [...groups]);
          }
          break;
        }
        default:
          continue;
      }
      // 只记上面明确匹配的分区。外层 partial-clone 已计入卡顿，不重复归因。
      recordMainThreadBreakdown('state.snapshot.slice.' + kind, performance.now() - started);
    }
    return pending;
  }

  /**
   * 通用「候选实体 vs 序列化缓存」同步：只 stringify 当前侧，与缓存的上次落库
   * 字符串比较；删除检测 = 缓存 key 集 − 当前 id 集。bulkWrite 成功后才更新缓存。
   */
  private async syncCollection<T, Encoding extends string | SerializedProject = string>(input: {
    /** 主线程诊断里的分段名后缀，例如 branches。 */
    label: string;
    collection: { bulkWrite(operations: Array<unknown>, options?: { ignoreUndefined: boolean }): Promise<unknown> };
    cache: Map<string, Encoding>;
    currentIds: ReadonlySet<string>;
    candidates: Iterable<[string, T]>;
    serialize: (id: string, entity: T) => { json: Encoding; replacement: Record<string, unknown> };
    onRemoved?: (id: string) => void;
    prepare?: () => Promise<void>;
  }): Promise<void> {
    const ops: unknown[] = [];
    const upserts: Array<[string, Encoding]> = [];
    const removals: string[] = [];
    // 只在不可变快照上分片。小批直接完成，大批即使全命中缓存也要给 HTTP/SSE
    // 处理机会。保持原有单批提交和确认顺序，不把等待调度的时间记为主线程开销。
    let sliceStart = performance.now();
    let inspected = 0;
    let serializedBytes = 0;
    const recordSlice = () => recordMainThreadSection(
      `state.persist.serialize.${input.label}`, performance.now() - sliceStart, serializedBytes,
    );
    const overBudget = () => performance.now() - sliceStart >= 6;
    const nextSlice = async () => {
      recordSlice();
      await yieldToIO();
      sliceStart = performance.now();
      serializedBytes = 0;
      inspected = 0;
    };
    for (const [id, entity] of input.candidates) {
      if (inspected >= 128 || (inspected > 0 && overBudget())) await nextSlice();
      inspected++;
      // 合并期间可能残留「已被删除实体」的旧克隆——以最新 id 集为准跳过。
      if (!input.currentIds.has(id)) continue;
      const { json, replacement } = input.serialize(id, entity);
      serializedBytes += json.length;
      const blocked = this.oversized.get(input.label + '/' + id);
      if (blocked && (typeof json === 'string' ? blocked.json === json : json.equals(blocked.json))) throw blocked.error;
      const previous = input.cache.get(id);
      if (typeof json === 'string' ? previous === json : json.equals(previous)) continue;
      ops.push({ replaceOne: { filter: { _id: id }, replacement, upsert: true } });
      upserts.push([id, json]);
    }
    // 即使只保存一个实体也要扫描缓存键以识别删除。查键很轻，只按时间让出。
    let checked = 0;
    for (const id of input.currentIds instanceof ProjectIds ? input.currentIds.removed : input.cache.keys()) {
      if (++checked % 128 === 0 && overBudget()) await nextSlice();
      if (input.currentIds.has(id)) continue;
      ops.push({ deleteOne: { filter: { _id: id } } });
      removals.push(id);
    }
    recordSlice();
    if (ops.length === 0) return;
    // An unchanged oversize document must not restage its history on other saves.
    if (input.prepare) await input.prepare();
    try {
      await input.collection.bulkWrite(ops, input.label === 'deploymentRuns' ? { ignoreUndefined: true } : undefined);
    } catch (error) {
      // The server may already have applied part of a batch. Even a revert to
      // the old value must write again. Preserve keys for deletion detection.
      if (isSizeError(error) && upserts.length === 1) {
        const [[id, json]] = upserts;
        this.oversized.set(input.label + '/' + id, { json, error });
      }
      for (const [id] of upserts) input.cache.set(id, '' as Encoding);
      for (const id of removals) input.cache.set(id, '' as Encoding);
      throw error;
    }
    for (const [id, json] of upserts) {
      this.oversized.delete(input.label + '/' + id);
      input.cache.set(id, json);
    }
    for (const id of removals) this.oversized.delete(input.label + '/' + id);
    for (const id of removals) { input.cache.delete(id); input.onRemoved?.(id); }
  }

  private async persistProjects(currentIds: ReadonlySet<string>, candidates: Iterable<[string, Project]>, now: string): Promise<void> {
    const plans: HistoryPlan[] = [];
    const rows = new Map<string, Project>();
    for (const [id, project] of candidates) {
      const projection = this.history?.project(project, id);
      if (projection) plans.push(projection.plan);
      rows.set(id, projection?.value ?? project);
    }
    await this.syncCollection({
      label: 'projects',
      collection: this.handle.projectsCollection(),
      cache: this.persistedJson.projects,
      currentIds,
      candidates: rows,
      prepare: async () => {
        for (const plan of plans) await this.history!.prepare(plan);
      },
      serialize: (id, project) => ({
        json: SerializedProject.from(project),
        replacement: { _id: id, doc: project, updatedAt: now },
      }),
    });
    for (const plan of plans) await this.history?.committed(plan);
    if (currentIds instanceof ProjectIds) {
      for (const id of currentIds.removed) await this.history?.removed(id);
    }
  }

  private async persistBranches(currentIds: ReadonlySet<string>, candidates: Iterable<[string, BranchEntry]>, now: string): Promise<void> {
    await this.syncCollection({
      label: 'branches',
      collection: this.handle.branchesCollection(),
      cache: this.persistedJson.branches,
      currentIds,
      candidates,
      serialize: (id, branch) => ({
        json: stableJson(branch),
        replacement: { _id: id, projectId: branch.projectId, doc: branch, updatedAt: now },
      }),
    });
  }

  private async persistDeploymentRuns(projectId: string, currentIds: ReadonlySet<string>, candidates: Iterable<[string, RunWithIntent]>, now: string, generation: number): Promise<void> {
    const collection = this.handle.deploymentRunsCollection();
    const serialize = (id: string, { run, intent }: RunWithIntent) => {
      const sanitized = sanitizeDeploymentRun(run);
      return { json: stableJson({ run: sanitized, intent }), replacement: {
        _id: id, projectId: sanitized.projectId, branchId: sanitized.branchId, doc: sanitized,
        ...(intent ? { executionIntent: intent } : {}), updatedAt: now,
      } };
    };
    const ordinary: Array<[string, RunWithIntent]> = [];
    for (const [id, entity] of candidates) {
      const critical = this.deploymentRunReceipts.some((receipt) => receipt.id === id && receipt.generation <= generation);
      if (this.rejectedRunPairs.has(id)) {
        if (!critical && this.rejectedRunPairs.get(id) === serialize(id, entity).json) {
          throw new Error('Rejected deployment requires cancellation or a new receipt');
        }
        this.rejectedRunPairs.delete(id);
      }
      if (!critical || !currentIds.has(id)) { ordinary.push([id, entity]); continue; }
      const { json, replacement } = serialize(id, entity);
      if (!this.hasConfirmedDeploymentRun(id, json)) {
        const epoch = this.deploymentRunConfirmationEpoch;
        try {
          // 单实体确认不受后续无关实体/全局状态失败影响，也不借整批成功推断自身成功。
          // 显式操作期限优先于客户端CSOT；否则30秒默认会覆盖原5秒确认预算。
          await collection.replaceOne({ _id: id }, replacement, { upsert: true, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 }, maxTimeMS: 5000, timeoutMS: 5000, ignoreUndefined: true });
        } catch (error) {
          // Mongo 可能已完成写入但确认连接中断；只接受主节点多数读到的精确配对记录。
          const stored = await collection.findOne({ _id: id }, { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000, timeoutMS: 5000 }).catch(() => null);
          if (!stored || stableJson({ run: sanitizeDeploymentRun(stored.doc), intent: stored.executionIntent }) !== json) throw error;
        }
        this.persistedJson.deploymentRuns.set(id, json);
        this.confirmedDeploymentRuns.set(id, { json, generation, epoch });
      }
      this.settleDeploymentRunReceipts(id, generation, json);
    }
    await this.syncCollection({
      label: 'deploymentRuns',
      collection,
      cache: this.persistedJson.deploymentRuns,
      currentIds,
      candidates: ordinary,
      serialize,
      onRemoved: (id) => {
        this.rejectedRunPairs.delete(id);
        if (this.liveStateRef?.deploymentRuns?.[id]) return;
        this.confirmedDeploymentRuns.delete(id);
        this.deploymentRunDirtyIds.delete(id);
      },
    });
    for (const receipt of [...this.deploymentRunReceipts]) {
      if (receipt.projectId === projectId && receipt.generation <= generation) this.settleDeploymentRunReceipts(receipt.id, generation, this.confirmedDeploymentRuns.get(receipt.id)?.json);
    }
  }

  private hasConfirmedDeploymentRun(id: string, expected: string): boolean {
    const confirmed = this.confirmedDeploymentRuns.get(id);
    return Boolean(confirmed && confirmed.json === expected && confirmed.epoch === this.deploymentRunConfirmationEpoch
      && confirmed.generation >= Math.max(this.deploymentRunDirtyGeneration, this.deploymentRunDirtyIds.get(id) || 0));
  }

  private settleDeploymentRunReceipts(id: string, generation: number, json?: string): void {
    const ready = this.deploymentRunReceipts.filter((receipt) => receipt.id === id && receipt.generation <= generation);
    this.deploymentRunReceipts = this.deploymentRunReceipts.filter((receipt) => !ready.includes(receipt));
    for (const receipt of ready) {
      const confirmed = this.confirmedDeploymentRuns.get(id);
      if (receipt.expected === json && confirmed?.epoch === this.deploymentRunConfirmationEpoch
        && confirmed.generation >= receipt.generation) receipt.resolve();
      else receipt.reject(new Error('Deployment run changed before critical persistence'));
    }
  }

  private async persistDeploymentVersions(currentIds: ReadonlySet<string>, candidates: Iterable<[string, DeploymentVersion]>, now: string): Promise<void> {
    await this.syncCollection({
      label: 'deploymentVersions',
      collection: this.handle.deploymentVersionsCollection(),
      cache: this.persistedJson.deploymentVersions,
      currentIds,
      candidates,
      serialize: (id, version) => ({
        json: stableJson(version),
        replacement: { _id: id, projectId: version.projectId, doc: version, updatedAt: now },
      }),
    });
  }

  private async persistSelfUpdateHistory(list: SelfUpdateRecord[] | undefined, now: string): Promise<void> {
    const candidates = selfUpdateCandidates(list);
    await this.syncCollection({
      label: 'selfUpdateHistory',
      collection: this.handle.selfUpdateHistoryCollection(),
      cache: this.persistedJson.selfUpdateHistory,
      currentIds: new Set(candidates.map(([id]) => id)),
      candidates,
      serialize: (id, record) => ({
        json: stableJson(record),
        replacement: { _id: id, ts: record.ts || '', doc: record, updatedAt: now },
      }),
    });
  }

  // An append can also evict older deliveries. Always retain the complete
  // post-prune ID set for removals, without copying the other payloads.
  private snapshotDeliveries(list: GithubWebhookDelivery[], dirty: Set<string> | null): DeliverySnapshot {
    // A prior unacknowledged write may own another delivery. Snapshot the
    // entire list in that case so a forced flush cannot overwrite its changes.
    if (!dirty || this.writeInFlight || this.pendingWrite) return structuredClone(list);
    const ids = new Set<string>();
    const entities = new Map<string, GithubWebhookDelivery>();
    for (const row of pruneWebhookDeliveries(list)) {
      const id = webhookDeliveryDocId(row);
      // Legacy IDs may collide after normalization. Preserve full list ordering.
      if (id !== row.id || ids.has(id)) return structuredClone(list);
      ids.add(id);
      if (dirty.has(id) || !this.persistedJson.webhookDeliveries.get(id)) {
        entities.set(id, structuredClone(row));
      }
    }
    return { ids, entities };
  }

  private async persistWebhookDeliveries(list: DeliverySnapshot | undefined, now: string): Promise<void> {
    const slice = list && !Array.isArray(list) ? list : undefined;
    const all = slice ? [] : webhookDeliveryCandidates(Array.isArray(list) ? list : undefined);
    await this.syncCollection({
      label: 'webhookDeliveries',
      collection: this.handle.webhookDeliveriesCollection(),
      cache: this.persistedJson.webhookDeliveries,
      currentIds: slice?.ids ?? new Set(all.map(([id]) => id)),
      candidates: slice?.entities ?? all,
      serialize: (id, delivery) => ({
        json: stableJson(delivery),
        replacement: { _id: id, receivedAt: delivery.receivedAt || '', doc: delivery, updatedAt: now },
      }),
    });
  }

  private async persistActivityLogs(slice: NonNullable<PendingWrite['activity']>, now: string): Promise<void> {
    await this.syncCollection({
      label: 'activityLogs',
      collection: this.handle.activityLogsCollection(),
      cache: this.persistedJson.activityLogs,
      currentIds: slice.ids,
      candidates: slice.entities,
      serialize: (id, entry) => ({
        json: stableJson(entry.log),
        replacement: { _id: id, projectId: entry.projectId, at: entry.log.at || '', doc: entry.log, updatedAt: now },
      }),
    });
  }

  private async persistAcceptanceTasks(currentIds: ReadonlySet<string>, candidates: Iterable<[string, StoredAcceptanceTask]>, now: string): Promise<void> {
    await this.syncCollection({
      label: 'acceptanceTasks',
      collection: this.handle.acceptanceTasksCollection(),
      cache: this.persistedJson.acceptanceTasks,
      currentIds,
      candidates,
      serialize: (id, task) => ({
        json: stableJson(task),
        replacement: { _id: id, projectId: task.projectId, doc: task, updatedAt: now },
      }),
    });
  }

  /** 不读无关历史。只比较已确认的三个根字段，首写、大小变化或尚无可用基线时照常核算文档预算。 */
  private snapshotAccessTimes(live: CdsState, baseline: GlobalFields, expectedAt: string): GlobalSnapshot | undefined | null {
    const fields = new Map(baseline);
    const set: Record<string, unknown> = {};
    let bytes = 0;
    for (const key of ['principals', 'userCredentials', 'globalAgentKeys'] as const) {
      const before = baseline.get(key);
      // 设备协作标记只保存在分片中。访问时间快照使用同样的内联字段，不能把它写回全局文档。
      const value = key === 'userCredentials'
        ? live.userCredentials?.map(({ projectCollaboration: _, ...base }: UserCredential) => base)
        : live[key];
      const after = JSON.stringify(value);
      if (before === after) continue;
      if (before === undefined || after === undefined || Buffer.byteLength(before) !== Buffer.byteLength(after)) return null;
      fields.set(key, after);
      set['state.' + key] = value;
      bytes += Buffer.byteLength(after);
    }
    if (!bytes) return;
    return { kind: 'patch', expectedAt, fields, update: { $set: structuredClone(set) }, bytes, group: 'accessTimes' };
  }

  private snapshotGlobal(live: CdsState, mode: 'partial' | 'full' | 'import' = 'partial', globalChange?: StateSaveHint['globalChange'],
    trace?: GlobalSnapshotTrace): GlobalSnapshot | undefined {
    const fields: GlobalFields = new Map();
    const full = mode !== 'partial';
    const idle = !full && !this.writeInFlight && !this.pendingWrite && !this.forceGlobalRewrite && !!this.persistedGlobalFields;
    const reuseHistory = idle && !!globalChange && !!this.confirmedGlobalAt && !this.unsavedAcceptanceTasks
      && !this.history?.needsCleanup('global') && !this.windows?.needsCleanup();
    if (reuseHistory && globalChange === 'accessTimes' && this.confirmedGlobalAt && this.handle.updateGlobal && this.persistedGlobalFields) {
      const projected = this.snapshotAccessTimes(live, this.persistedGlobalFields, this.confirmedGlobalAt);
      if (projected !== null) {
        if (trace) trace.projection = 'timestamps';
        return projected;
      }
    }
    if (trace && reuseHistory && this.history) trace.projection = 'reuse-eligible';
    const windows = this.windows?.projection(mode === 'import', idle);
    const source = mode !== 'import' && this.windows && live.releaseRuns
      ? { ...live, releaseRuns: this.windows.pending(live.releaseRuns) } : live;
    const projection = this.history?.project(source, undefined, reuseHistory);
    const history = projection?.plan;
    const rest = globalRestOf(projection?.value ?? source, fields, windows, source.releaseBatches);
    if (history) this.history!.finishLedgers(rest, fields, history);
    // flush 可在上一次写尚未确认时排入新的快照（包括 A→B→A）。此时不能相对 A 做差分。
    if (idle && this.persistedGlobalFields) {
      const changed = changedRoots(this.persistedGlobalFields, fields);
      if (!changed.length && !(windows && this.windows!.needsWrite(windows)) && !this.history?.needsCleanup('global')) return;
      if (changed.length && this.confirmedGlobalAt && this.handle.updateGlobal
        && changed.every(key => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) && key !== 'constructor' && key !== 'prototype')) {
        const set: Record<string, unknown> = {};
        const unset: Record<string, ''> = {};
        let bytes = 0;
        for (const key of changed) {
          // 只拼接固定的顶层字段，绝不把项目名、分支名或数组下标拼入 Mongo 路径。
          const path = 'state.' + key;
          if (!fields.has(key)) unset[path] = '';
          else {
            set[path] = rest[key as keyof GlobalRest];
            bytes += Buffer.byteLength(fields.get(key) ?? 'null');
          }
        }
        const update: GlobalUpdate = { $set: structuredClone(set) };
        if (Object.keys(unset).length) update.$unset = unset;
        return { kind: 'patch', windows, history, expectedAt: this.confirmedGlobalAt, fields, update, bytes, group: globalPatchGroup(changed) };
      }
    }
    // 全量路径的输入已是独立快照；其余情况不能让异步写持有 live 里的对象。
    return { kind: 'replace', windows, history, state: full ? rest : structuredClone(rest), fields };
  }

  private async persistGlobalRest(snapshot: GlobalSnapshot, now: string): Promise<void> {
    if (this.oversizedGlobal && !changedRoots(this.oversizedGlobal.fields, snapshot.fields).length) {
      throw this.oversizedGlobal.error;
    }
    this.oversizedGlobal = undefined;
    try {
      if (snapshot.windows) await this.windows!.prepare(snapshot.windows);
      if (snapshot.history && (snapshot.history.parts.size || snapshot.history.auth.size)) await this.history!.prepare(snapshot.history);
      if (snapshot.kind === 'patch') {
        if (this.confirmedGlobalAt !== snapshot.expectedAt || !this.handle.updateGlobal) {
          throw new Error('global snapshot baseline changed');
        }
        // 同一毫秒内的连续 flush 也要推进版本，避免旧快照重复命中。
        if (now <= snapshot.expectedAt) now = new Date(Date.parse(snapshot.expectedAt) + 1).toISOString();
        const matched = await timeMainThreadSection('state.persist.global.patch.' + snapshot.group, () =>
          this.handle.updateGlobal!({ _id: GLOBAL_DOC_ID, updatedAt: snapshot.expectedAt },
            { ...snapshot.update, $set: { ...snapshot.update.$set, updatedAt: now } }), () => snapshot.bytes);
        if (!matched) throw new Error('global snapshot version mismatch');
      } else {
        if (!this.forceGlobalRewrite && this.persistedGlobalFields
          && !changedRoots(this.persistedGlobalFields, snapshot.fields).length) {
          if (snapshot.windows) await this.windows!.committed(snapshot.windows);
          if (snapshot.history) await this.history!.committed(snapshot.history);
          return;
        }
        await this.handle.globalCollection().replaceOne(
          { _id: GLOBAL_DOC_ID },
          { _id: GLOBAL_DOC_ID, state: snapshot.state, updatedAt: now },
          { upsert: true },
        );
      }
      if (snapshot.windows) await this.windows!.committed(snapshot.windows);
      if (snapshot.history) await this.history!.committed(snapshot.history);
      this.persistedGlobalFields = snapshot.fields;
      this.confirmedGlobalAt = now;
      this.forceGlobalRewrite = false;
      this.unsavedAcceptanceTasks = false;
    } catch (error) {
      if (isSizeError(error)) this.oversizedGlobal = { fields: snapshot.fields, error };
      // 断线可能发生在服务器写入后。即使内存已回到旧值，恢复也必须重新确认整份文档。
      this.persistedGlobalFields = null;
      this.confirmedGlobalAt = null;
      throw error;
    }
  }

  /** Dispatch at snapshot time, even while global IO or another project is stalled.
   * Per-entity ids are partitioned before issuing writes, including tombstones. */
  private dispatchProjects(pending: PendingWrite) {
    const full = pending.full;
    const groups = new Map<string, PendingWrite>();
    const group = (id: string) => {
      let work = groups.get(id);
      if (!work) groups.set(id, work = { full: null, generation: pending.generation });
      return work;
    };
    function all<T>(entries: [string, T][]): EntitySlice<T> {
      const entities = new Map(entries);
      return { ids: new Set(entities.keys()), entities };
    }
    const activity = full ? full.activityLogs ?? {} : pending.activityLogs;
    this.partition.projects.split(full ? all((full.projects ?? []).map(p => [p.id, p])) : pending.projects,
      (id, slice) => { group(id).projects = slice; });
    this.partition.branches.split(full ? all(Object.entries(full.branches ?? {})) : pending.branches,
      (id, slice) => { group(id).branches = slice; });
    this.partition.deploymentRuns.split(full ? all(Object.entries(full.deploymentRuns ?? {}).map(([id, run]) =>
      [id, runWithIntent(full, id, run)])) : pending.deploymentRuns, (id, slice) => { group(id).deploymentRuns = slice; });
    this.partition.deploymentVersions.split(full ? all(Object.entries(full.deploymentVersions ?? {})) : pending.deploymentVersions,
      (id, slice) => { group(id).deploymentVersions = slice; });
    this.partition.activity.split(activity && all(activityLogCandidates(activity)),
      (id, slice) => { group(id).activity = slice; });
    this.partition.acceptanceTasks.split(full ? all(acceptanceTaskEntries(full.acceptanceTasks)) : pending.acceptanceTasks,
      (id, slice) => { group(id).acceptanceTasks = slice; });
    // Preserve one yielding bulk insert on a large empty-store bootstrap.
    // Fall back to the individual queues if that write was only partly applied.
    if (groups.size >= 128 && !this.persistedJson.projects.size && !this.deploymentRunReceipts.length &&
      [...groups].every(([id, work]) => work.projects?.ids.has(id) && !this.writes.busy(id))) {
      const rows = new Map<string, Project>();
      for (const [id, work] of groups) rows.set(id, work.projects!.entities.get(id) as Project);
      const batch = yieldToIO().then(() => this.persistProjects(new ProjectIds(rows.keys()), rows, new Date().toISOString()))
        .then(() => true, () => false);
      for (const work of groups.values()) work.initialBatch = batch;
    }
    for (const [id, work] of groups) {
      if (!this.quarantined.has(id)) this.writes.enqueue(id, work);
    }
    delete pending.projects;
    delete pending.branches;
    delete pending.deploymentRuns;
    delete pending.deploymentVersions;
    delete pending.activityLogs;
    delete pending.acceptanceTasks;
  }

  private async persistShared(pending: PendingWrite) {
    const now = new Date().toISOString();
    const full = pending.full;
    if (full || pending.selfUpdateHistory) await this.persistSelfUpdateHistory(full?.selfUpdateHistory ?? pending.selfUpdateHistory, now);
    if (full || pending.webhookDeliveries) await this.persistWebhookDeliveries(full?.githubWebhookDeliveries ?? pending.webhookDeliveries, now);
    // Do not remove legacy inline data until every destination has acknowledged it.
    if (this.forceGlobalRewrite || this.unsavedAcceptanceTasks) {
      if (this.quarantined.size) throw new Error('Legacy migration requires all project histories');
      await this.writes.barrier();
    }
    const global = full
      ? timeMainThreadSection('state.persist.serialize.global', () => this.snapshotGlobal(full, 'full'))
      : pending.globalRest;
    if (global) await this.persistGlobalRest(global, now);
  }

  private async persistProject(projectId: string, pending: PendingWrite): Promise<void> {
    const now = new Date().toISOString();
    if (pending.projects && !(pending.initialBatch && await pending.initialBatch)) {
      const { ids, entities } = pending.projects;
      const replacements = new Map<string, Project>();
      for (const [id, value] of entities) {
        if (!ids.has(id)) continue;
        if (!(value instanceof ProjectKeyUsageSnapshot)) { replacements.set(id, value); continue; }
        // 先保留删除检测的 id，异常或未命中时仍由下次完整保存对账。
        const cache = this.persistedJson.projects;
        const previous = cache.get(id);
        cache.set(id, '');
        const matched = await this.handle.recordProjectKeyUse!(id, value.stamp, now);
        if (matched && previous && cache.get(id) === '') cache.set(id, previous.stamped(value.stamp));
        recordMainThreadSection(matched ? 'state.persist.project-key-use' : 'state.persist.project-key-missing', 0, 0);
      }
      await this.persistProjects(ids, replacements, now);
    }
    if (pending.branches) await this.persistBranches(pending.branches.ids, pending.branches.entities, now);
    if (pending.deploymentVersions) await this.persistDeploymentVersions(pending.deploymentVersions.ids, pending.deploymentVersions.entities, now);
    if (pending.deploymentRuns) await this.persistDeploymentRuns(projectId, pending.deploymentRuns.ids, pending.deploymentRuns.entities, now, pending.generation);
    if (pending.activity) await this.persistActivityLogs(pending.activity, now);
    if (pending.acceptanceTasks) await this.persistAcceptanceTasks(pending.acceptanceTasks.ids, pending.acceptanceTasks.entities, now);
  }

  private drainWrites(): void {
    if (this.writeInFlight) return;
    this.writeInFlight = true;
    void (async () => {
      let generation = 0;
      try {
        while (this.pendingWrite) {
          const pending = this.pendingWrite;
          generation = pending.generation;
          this.pendingWrite = null;
          await this.persistShared(pending);
          if (pending.full || pending.globalRest) this.onCapacityWrite?.('global', false);
          this.persistedGeneration = generation;
          this.lastWriteError = null;
          this.unreportedSharedFailure = false;
          this.resolveFlushWaiters();
        }
      } catch (err) {
        this.failedGeneration = Math.max(this.failedGeneration, generation);
        this.lastWriteError = err;
        if (isSizeError(err)) this.onCapacityWrite?.('global', true);
        this.unreportedSharedFailure = !this.flushWaiters.length;
        console.error('[state] mongo-split persistence failed; unsaved state retained for retry');
        // 失败的 pending 已被消费丢弃，其中的变更无法靠后续 hint 快照找回；
        // 序列化缓存只在写成功后更新、仍反映 DB 真实内容，下一次 takeSnapshot
        // 强制全量即可把丢失的变更重新 diff 回来。
        this.needFullResync = true;
        // Codex P1(PR #1213)：写失败期间若已有下一笔 partial 排队，finally 会
        // 立即把它以 partial 落库 → persistedGeneration 越过失败代次，flush()
        // 谎报成功而失败变更仍缺失，要等下一次无关 save 才被全量对账补回。
        // 修复：把排队中的 partial 就地升级为全量快照 —— live state 包含全部
        // 业务变更，序列化缓存仍反映 DB 真相，全量 diff 会把被丢弃的变更一并
        // 找回（排队中的本就是 full 则它自身即对账，两种情况都消费 needFullResync）。
        const queued = this.pendingWrite;
        if (queued && !queued.full && this.liveStateRef) {
          const snapshot = this.cloneFullState(this.liveStateRef, 'write-recovery');
          this.cache = snapshot;
          this.pendingWrite = { generation: queued.generation, full: snapshot };
          this.needFullResync = false;
        } else if (queued?.full) {
          this.needFullResync = false;
        } else if (this.liveStateRef) {
          // 失败本身也是待保存工作，不依赖下一条业务操作才重试。
          this.dirtyState = this.liveStateRef;
          this.dirtyAll = true;
          this.dirtyAllCaller = [];
          this.dirtyGeneration = this.writeGeneration;
        }
        this.rejectFlushWaiters(err);
      } finally {
        this.writeInFlight = false;
        if (this.pendingWrite) this.drainWrites();
        else if (generation < this.writeGeneration || !isSizeError(this.lastWriteError)) this.scheduleSnapshot();
      }
    })();
  }

  private resolveFlushWaiters(): void {
    const pending: typeof this.flushWaiters = [];
    for (const waiter of this.flushWaiters) {
      if (waiter.generation <= this.persistedGeneration) waiter.resolve();
      else pending.push(waiter);
    }
    this.flushWaiters = pending;
  }

  private rejectFlushWaiters(err: unknown): void {
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    for (const waiter of waiters) waiter.reject(err);
  }

  async forceFullSave(state: CdsState): Promise<void> {
    if (this.quarantined.size) throw this.quarantineError;
    // A concurrent majority confirmation for the exact imported pair can
    // finish after import. Its previous epoch can no longer satisfy a receipt.
    await this.writes.barrier(undefined, false, work => {
      // Only a standalone confirmation of this exact pair is harmless. Every
      // unrelated owner, tombstone and queued successor must still drain.
      const slice = work.deploymentRuns;
      if (work.projects || work.branches || work.deploymentVersions || work.activity || work.acceptanceTasks ||
          !slice || slice.entities.size !== 1 || !(slice.ids instanceof ProjectIds) || slice.ids.removed.size) return false;
      const [id, pair] = slice.entities.entries().next().value!;
      const run = state.deploymentRuns?.[id];
      if (!run) return false;
      const json = stableJson({ run: sanitizeDeploymentRun(run), intent: state.deploymentIntents?.[id] });
      return this.deploymentRunReceipts.some(r => r.id === id && r.expected === json && r.generation <= work.generation) &&
        json === stableJson({ run: sanitizeDeploymentRun(pair.run), intent: pair.intent });
    });
    if (this.writeInFlight || this.pendingWrite) await this.flushShared();
    // 导入走普通批量写；不能继承导入前凭据，也不能被迟到的旧确认重新激活。
    this.deploymentRunConfirmationEpoch++;
    this.confirmedDeploymentRuns.clear();
    this.rejectedRunPairs.clear();
    this.oversized.clear();
    this.oversizedGlobal = undefined;
    // 全量写覆盖任何挂起的增量快照，避免 takeSnapshot 再做一次冗余落盘。
    this.liveStateRef = state;
    this.dirtyState = null;
    this.dirtyAll = false;
    this.dirtyAllCaller = [];
    this.dirtyKinds = new Set();
    this.globalChange = 'accessTimes';
    this.globalWriter = undefined;
    this.dirtyIds = new Map();
    this.usageOnly.clear();
    this.projectWriters.clear();
    this.pendingWrite = null;
    this.cache = this.cloneFullState(state, 'explicit-save', snapshotCallers(new Error().stack));

    const snapshot = this.cache;
    const now = new Date().toISOString();

    // 先写验收记录再重写 global：中途失败时，旧 global 里的记录还在。
    const tasks = acceptanceTaskEntries(snapshot.acceptanceTasks);
    const newTaskIds = new Set(tasks.map(([id]) => id));
    const taskOps: unknown[] = tasks.map(([id, task]) => ({
      replaceOne: { filter: { _id: id }, replacement: { _id: id, projectId: task.projectId, doc: task, updatedAt: now }, upsert: true },
    }));
    for (const { _id } of await this.handle.acceptanceTasksCollection().find().toArray()) {
      if (!newTaskIds.has(_id)) taskOps.push({ deleteOne: { filter: { _id } } });
    }
    if (taskOps.length > 0) await this.handle.acceptanceTasksCollection().bulkWrite(taskOps);

    this.confirmedGlobalAt = null;
    this.persistedGlobalFields = null;
    await this.persistGlobalRest(this.snapshotGlobal(snapshot, 'import')!, now);

    const newProjectIds = new Set((snapshot.projects || []).map((p) => p.id));
    const existingProjects = await this.handle.projectsCollection().find().toArray();
    const projected = (snapshot.projects || []).map(project => this.history?.project(project, project.id));
    for (const item of projected) if (item) await this.history!.prepare(item.plan);
    const storedProjects = (snapshot.projects || []).map((project, i) => projected[i]?.value ?? project);
    const projectOps: unknown[] = storedProjects.map((project) => ({
      replaceOne: {
        filter: { _id: project.id },
        replacement: { _id: project.id, doc: project, updatedAt: now },
        upsert: true,
      },
    }));
    for (const id of existingProjects.map((d) => d._id)) {
      if (!newProjectIds.has(id)) projectOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (projectOps.length > 0) await this.handle.projectsCollection().bulkWrite(projectOps);
    for (const item of projected) if (item) await this.history!.committed(item.plan);
    for (const { _id } of existingProjects) if (!newProjectIds.has(_id)) await this.history?.removed(_id);

    const newBranchIds = new Set(Object.keys(snapshot.branches || {}));
    const existingBranches = await this.handle.branchesCollection().find().toArray();
    const branchOps: unknown[] = Object.values(snapshot.branches || {}).map(
      (branch) => ({
        replaceOne: {
          filter: { _id: branch.id },
          replacement: {
            _id: branch.id,
            projectId: branch.projectId,
            doc: branch,
            updatedAt: now,
          },
          upsert: true,
        },
      }),
    );
    for (const id of existingBranches.map((d) => d._id)) {
      if (!newBranchIds.has(id)) branchOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (branchOps.length > 0) await this.handle.branchesCollection().bulkWrite(branchOps);

    const runs = Object.values(snapshot.deploymentRuns || {}).map(sanitizeDeploymentRun);
    const newRunIds = new Set(runs.map((run) => run.id));
    const existingRuns = await this.handle.deploymentRunsCollection().find().toArray();
    const runOps: unknown[] = runs.map((run) => ({
      replaceOne: {
        filter: { _id: run.id },
        replacement: {
          _id: run.id,
          projectId: run.projectId,
          branchId: run.branchId,
          doc: run,
          ...(snapshot.deploymentIntents?.[run.id] ? { executionIntent: snapshot.deploymentIntents[run.id] } : {}),
          updatedAt: now,
        },
        upsert: true,
      },
    }));
    for (const id of existingRuns.map((record) => record._id)) {
      if (!newRunIds.has(id)) runOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (runOps.length > 0) await this.handle.deploymentRunsCollection().bulkWrite(runOps, { ignoreUndefined: true });

    const versions = Object.values(snapshot.deploymentVersions || {});
    const newVersionIds = new Set(versions.map((version) => version.id));
    const existingVersions = await this.handle.deploymentVersionsCollection().find().toArray();
    const versionOps: unknown[] = versions.map((version) => ({
      replaceOne: {
        filter: { _id: version.id },
        replacement: {
          _id: version.id,
          projectId: version.projectId,
          doc: version,
          updatedAt: now,
        },
        upsert: true,
      },
    }));
    for (const id of existingVersions.map((record) => record._id)) {
      if (!newVersionIds.has(id)) versionOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (versionOps.length > 0) await this.handle.deploymentVersionsCollection().bulkWrite(versionOps);

    const history = (snapshot.selfUpdateHistory || [])
      .slice(-MAX_SELF_UPDATE_HISTORY)
      .map(sanitizeSelfUpdateRecord);
    const newHistoryIds = new Set(history.map((record, index) => selfUpdateRecordId(record, index)));
    const existingHistory = await this.handle.selfUpdateHistoryCollection().find().toArray();
    const historyOps: unknown[] = history.map((record, index) => {
      const id = selfUpdateRecordId(record, index);
      return {
        replaceOne: {
          filter: { _id: id },
          replacement: { _id: id, ts: record.ts || '', doc: record, updatedAt: now },
          upsert: true,
        },
      };
    });
    for (const id of existingHistory.map((d) => d._id)) {
      if (!newHistoryIds.has(id)) historyOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (historyOps.length > 0) await this.handle.selfUpdateHistoryCollection().bulkWrite(historyOps);

    // Webhook deliveries：全量 upsert + 清掉 collection 里已不在快照中的文档。
    const deliveries = pruneWebhookDeliveries(snapshot.githubWebhookDeliveries || []);
    const newDeliveryIds = new Set(deliveries.map((d) => webhookDeliveryDocId(d)));
    const existingDeliveries = await this.handle.webhookDeliveriesCollection().find().toArray();
    const deliveryOps: unknown[] = deliveries.map((delivery) => {
      const id = webhookDeliveryDocId(delivery);
      return {
        replaceOne: {
          filter: { _id: id },
          replacement: { _id: id, receivedAt: delivery.receivedAt || '', doc: delivery, updatedAt: now },
          upsert: true,
        },
      };
    });
    for (const id of existingDeliveries.map((d) => d._id)) {
      if (!newDeliveryIds.has(id)) deliveryOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (deliveryOps.length > 0) await this.handle.webhookDeliveriesCollection().bulkWrite(deliveryOps);

    // Activity logs：同上，逐项目 ring buffer 截断后全量对齐。
    const newActivityIds = new Set<string>();
    const activityOps: unknown[] = [];
    for (const [projectId, logs] of Object.entries(snapshot.activityLogs || {})) {
      for (const log of (logs || []).slice(-MAX_ACTIVITY_LOGS_PER_PROJECT)) {
        const id = activityLogDocId(projectId, log);
        newActivityIds.add(id);
        activityOps.push({
          replaceOne: {
            filter: { _id: id },
            replacement: { _id: id, projectId, at: log.at || '', doc: log, updatedAt: now },
            upsert: true,
          },
        });
      }
    }
    const existingActivity = await this.handle.activityLogsCollection().find().toArray();
    for (const id of existingActivity.map((d) => d._id)) {
      if (!newActivityIds.has(id)) activityOps.push({ deleteOne: { filter: { _id: id } } });
    }
    if (activityOps.length > 0) await this.handle.activityLogsCollection().bulkWrite(activityOps);

    this.forceGlobalRewrite = false; // 全量写已重写 global doc，legacy 剥离完成。
    this.unsavedAcceptanceTasks = false;
    // 全量写之后序列化缓存与 DB 强一致，按快照重建（口径同持久化路径）。
    this.rebuildSerializedCaches({ ...snapshot, projects: storedProjects }, {
      storedFields: this.persistedGlobalFields,
      includeSelfUpdate: true,
      includeDeliveries: true,
    });
    this.needFullResync = false;
    this.persistedGeneration = this.writeGeneration;
    this.lastWriteError = null;
  }

  /** Scoped barriers still require shared writes (e.g. the port allocator).
   * Shutdown, health and explicit full flush retain whole-store semantics. */
  async flush(projectId?: string | null): Promise<void> {
    if (this.unreportedSharedFailure && this.failedGeneration === this.writeGeneration && !this.writeInFlight) {
      this.unreportedSharedFailure = false;
      throw this.lastWriteError;
    }
    if (this.dirtyState) this.takeSnapshot();
    const results = await Promise.allSettled([
      this.flushShared(),
      projectId === null ? Promise.resolve() : this.writes.barrier(projectId, true),
    ]);
    for (const outcome of results) if (outcome.status === 'rejected') throw outcome.reason;
    if (projectId === undefined ? this.quarantined.size : projectId !== null && this.quarantined.has(projectId)) throw this.quarantineError;
  }

  private async flushShared(): Promise<void> {
    // 有未落盘的 dirty live state 时，先强制做一次快照入队——否则合并写推迟了
    // structuredClone，flush 等的 generation 永远进不了写管线、会一直挂起。
    if (this.dirtyState) this.takeSnapshot();
    const targetGeneration = this.writeGeneration;
    if (targetGeneration <= this.persistedGeneration) return;
    // 同代新重试在途或排队时，等待本次真实写终态，不能复用历史失败。
    if (
      targetGeneration <= this.failedGeneration && this.lastWriteError
      && !this.writeInFlight && !this.pendingWrite
    ) {
      throw this.lastWriteError;
    }
    await new Promise<void>((resolve, reject) => {
      this.flushWaiters.push({ generation: targetGeneration, resolve, reject });
      this.resolveFlushWaiters();
      this.drainWrites();
    });
  }

  async flushDeploymentRun(id: string): Promise<void> {
    const state = this.liveStateRef;
    const run = state?.deploymentRuns?.[id];
    if (!state || !run) throw new Error('Deployment run not found for critical persistence');
    if (this.quarantined.has(run.projectId)) throw this.quarantineError;
    const expected = stableJson({ run: sanitizeDeploymentRun(run), intent: state.deploymentIntents?.[id] });
    if (!this.writes.busy(run.projectId) && !this.dirtyState && this.hasConfirmedDeploymentRun(id, expected)) return;
    this.save(state, [{ kind: 'deploymentRuns', id }]);
    await new Promise<void>((resolve, reject) => {
      this.deploymentRunReceipts.push({ id, projectId: run.projectId, generation: this.writeGeneration, expected, resolve, reject });
      this.takeSnapshot();
      this.drainWrites();
    });
  }

  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      this.writes.reset();
      await this.handle.close();
    }
  }

  async isHealthy(): Promise<boolean> {
    if (this.quarantined.size || this.lastWriteError || this.writes.unhealthy()) return false;
    try {
      return await this.handle.ping();
    } catch {
      return false;
    }
  }

  /**
   * Seed utility: 把 JsonBackingStore 拿到的 state 一次性写入 split mongo。
   * 仅在所有 split 集合都为空时执行，避免覆盖已迁数据。
   */
  async seedIfEmpty(state: CdsState): Promise<boolean> {
    if (!(await this.emptyTarget())) {
      await this.history?.checkImport();
      return false;
    }
    if (this.history) {
      await this.history.initialImport(() => this.emptyTarget(), () => this.forceFullSave(state));
    } else await this.forceFullSave(state);
    return true;
  }

  private async emptyTarget(): Promise<boolean> {
    const [
      globalCount,
      projectsCount,
      branchesCount,
      deploymentRunsCount,
      deploymentVersionsCount,
      historyCount,
      deliveriesCount,
      activityCount,
      acceptanceTaskCount,
    ] = await Promise.all([
      this.handle.globalCollection().countDocuments({ _id: GLOBAL_DOC_ID }),
      this.handle.projectsCollection().countDocuments(),
      this.handle.branchesCollection().countDocuments(),
      this.handle.deploymentRunsCollection().countDocuments(),
      this.handle.deploymentVersionsCollection().countDocuments(),
      this.handle.selfUpdateHistoryCollection().countDocuments(),
      this.handle.webhookDeliveriesCollection().countDocuments(),
      this.handle.activityLogsCollection().countDocuments(),
      this.handle.acceptanceTasksCollection().countDocuments(),
    ]);
    if (
      globalCount > 0 ||
      projectsCount > 0 ||
      branchesCount > 0 ||
      deploymentRunsCount > 0 ||
      deploymentVersionsCount > 0 ||
      historyCount > 0 ||
      deliveriesCount > 0 ||
      activityCount > 0 ||
      acceptanceTaskCount > 0
    ) return false;

    return true;
  }
}
