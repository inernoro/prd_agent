/**
 * 自更新重启前排空在途部署（2026-07-27 会话实证，debt.cds.selfupdate-prebuilt #1）。
 *
 * 问题：同一次 push 会同时触发两件事——GitHub webhook 让 CDS 部署分支预览，
 * 以及生产 CDS 自更新到该 commit。自更新重启把在途的部署执行器一并杀掉，
 * 那次部署的心跳随即过期，看门狗把它收敛成 failed（`cds.run.interrupted`），
 * PR 的 CDS Deploy check 变红；更糟的情况是重启窗口内到达的 webhook 派发**整个丢失**
 * （连 run 记录都没有）。本 PR 期间复现 6 次以上，每次都要人工重新触发部署。
 *
 * 为什么不是「打开自动补发」：`CDS_DEPLOY_DISPATCH_RETRY_ENABLED` 那道闸是
 * 2026-06-24 为治「重试风暴」而默认关掉的——多个部署来源互相叠加把 CPU 打满、
 * 整个 CDS 进不去。补发是**事后补偿**，会把那个旧事故一起放回来。
 *
 * 所以走**事前避免**：重启前先等在途部署跑到终态。部署通常几分钟内结束，等它
 * 落地再重启，既不丢 run 也不需要任何重试。等待有上限，超时取消本次更新与重启，绝不打断其他项目。
 * 可经 `CDS_SELFUPDATE_DRAIN_TIMEOUT_MS` 调整；0 表示忙时立即取消，不能跳过保护。
 *
 * 判定做成纯函数，便于把「什么算在途」「什么时候该放弃等待」写成回归测试。
 *
 * 2026-07-28（发布系统阶段一·止血）：排空口径扩展到生产发布（ReleaseRun）。
 * 自更新此前只排空分支部署，压根不知道发布存在——而发布被腰斩的代价更大：run
 * 永远停在 running，在途守卫会因此拒绝该目标的一切新发布，这个发布目标从此发不
 * 出去。两条生命周期的状态语义不同（发布侧 running 是在途，部署侧 running 是成功
 * 终态），所以 run 上带 kind 区分，各走各的穷尽式终态表。
 */

import type { DeploymentRunStatus, ReleaseRun } from '../types.js';
import { summarizeDrain } from './self-restart-wait.js';

/**
 * 两条生命周期：分支预览部署（DeploymentRun）与生产发布（ReleaseRun）。
 *
 * 必须显式区分，因为同一个字面量 `running` 在两边语义**相反**：
 * 部署侧 `running` 是成功终态（历史语义），发布侧 `running` 是正在执行。
 * 单张按字符串取值的表会把在途发布判成终态，排空又变回半开的门。
 */
export type DrainableRunKind = 'deployment' | 'release';

/** run 里本模块关心的最小形状（部署与发布共用）。 */
export interface DrainableRun {
  id: string;
  status: string;
  /** 属于哪条生命周期；缺省按 'deployment' 处理（历史调用方不带该字段）。 */
  kind?: DrainableRunKind;
  operationId?: string | null;
  operationGeneration?: number;
  branchId?: string;
  /** 心跳时间（ISO）；用于识别「早已死掉但状态还挂在 running」的僵尸 run。 */
  heartbeatAt?: string;
  startedAt?: string;
}

/**
 * 全量状态 → 是否终态。CDS 的部署 run 以 `running` 表示**成功终态**（历史语义，
 * 见 deployment-runs 路由与 deployment-run.ts 的 TERMINAL_STATUSES）。
 *
 * 写成 `Record<DeploymentRunStatus, boolean>` 而不是「在途状态字面量数组」是
 * 刻意的（Codex 第三十六轮 P1）：初版枚举在途状态时漏掉了 `preparing` 与
 * `verifying`——两个货真价实的非终态，于是恰好停在这两步的部署照样会被重启
 * 杀掉，排空等于半开的门。Record 少一个键 TS 直接报错，以后新增状态**必须**
 * 在这里表态，不会再有静默漏项。
 */
const RUN_STATUS_TERMINAL: Record<DeploymentRunStatus, boolean> = {
  pending: false,
  queued: false,
  preparing: false,
  building: false,
  starting: false,
  verifying: false,
  running: true,
  failed: true,
  cancelled: true,
};

/**
 * 排空口径覆盖的发布状态集合。
 *
 * types.ts 把发布状态写成 `ReleaseRun` 的内联联合、没有导出具名类型，所以这里
 * 从字段类型推导，避免在本文件复制一份必然漂移的字面量清单。额外并上两个
 * 「过渡期成员」：`cancelled`（取消能力落地后会进入联合）与 `prechecking`
 * （计划中要清掉的死状态）。并集不削弱穷尽性——联合里任何新成员仍必须在下表
 * 出现，否则 TS 直接报错；只是让两侧可以各自先落地，不至于卡在编译错误上。
 */
type DrainableReleaseStatus = ReleaseRun['status'] | 'cancelled' | 'prechecking';

/**
 * 全量发布状态 → 是否终态。**照搬部署侧的穷尽式 `Record` 写法**（第三十六轮 P1
 * 的教训）：新增状态时编译期就报错，而不是运行期悄悄漏判。
 *
 * 注意与部署侧的语义差：发布侧 `running` / `healthchecking` / `rollback_running`
 * 都是**在途**，`success` / `failed` / `rollback_success` / `rollback_failed` /
 * `cancelled` 才是终态。`queued` 也算在途——它随时会被执行体接走，重启同样会把
 * 它连同守卫一起弄丢。
 */
const RELEASE_STATUS_TERMINAL: Record<DrainableReleaseStatus, boolean> = {
  queued: false,
  prechecking: false,
  running: false,
  healthchecking: false,
  rollback_running: false,
  success: true,
  failed: true,
  rollback_success: true,
  rollback_failed: true,
  cancelled: true,
};

export function isRunInFlight(run: DrainableRun): boolean {
  const raw = String(run.status || '').toLowerCase();
  if (!raw) return false; // 连状态都没有的记录没什么可等的
  const terminal = run.kind === 'release'
    ? RELEASE_STATUS_TERMINAL[raw as DrainableReleaseStatus]
    : RUN_STATUS_TERMINAL[raw as DeploymentRunStatus];
  // 不认识的状态按在途处理：本轮的漏洞就是「没登记 = 当成终态 = 不等」，
  // 保守一侧代价只是最多多等一个超时窗口，激进一侧代价是杀掉在途部署。
  return terminal !== true;
}

/**
 * 心跳超过此时长的 run 视为已死，不再等它（否则一个僵尸 run 能把自更新拖满整个
 * 超时窗口）。与看门狗的心跳过期口径同量级。
 */
export const DRAIN_STALE_HEARTBEAT_MS = 3 * 60_000;

export function isRunAlive(run: DrainableRun, nowMs: number): boolean {
  if (!isRunInFlight(run)) return false;
  const beat = Date.parse(run.heartbeatAt || run.startedAt || '');
  if (!Number.isFinite(beat)) return true; // 没有时间信息时保守当作活着
  return nowMs - beat <= DRAIN_STALE_HEARTBEAT_MS;
}

/** 所有尚未终结的 run；过期心跳由所属执行器处理，不能作为重启许可。 */
export function pendingRunsToDrain(runs: readonly DrainableRun[], nowMs: number): DrainableRun[] {
  // A missing heartbeat does not prove an operation is safe to interrupt.
  // Only its owner/reconciler may terminate it; self-update must fail closed.
  void nowMs;
  return runs.filter(isRunInFlight);
}

export const DEFAULT_SELF_UPDATE_DRAIN_TIMEOUT_MS = 5 * 60_000;
export const SELF_UPDATE_SAFE_WINDOW_MS = 30 * 60_000;

export function resolveSelfUpdateDrainTimeoutMs(body: unknown, env = process.env, fallbackMs = DEFAULT_SELF_UPDATE_DRAIN_TIMEOUT_MS): number {
  const request = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  for (const value of [request.drainTimeoutMs, request.restartDrainTimeoutMs,
    env.CDS_SELFUPDATE_DRAIN_TIMEOUT_MS, env.CDS_RESTART_DRAIN_TIMEOUT_MS]) {
    if (value === undefined || value === null || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallbackMs;
}

export class SelfUpdateRestartBlockedError extends Error {
  readonly code = 'self_update_restart_cancelled';
  constructor(readonly remaining: string[], readonly waitedMs: number, readonly operations = remaining.length) {
    super(`等待其他项目操作结束超时，仍有 ${operations} 个在途操作。已取消本次更新与重启。`);
    this.name = 'SelfUpdateRestartBlockedError';
  }
}

/* ------------------------------------------------------------------ *
 * 发布（ReleaseRun）接入排空
 *
 * 自更新重启把在途**发布**的执行体一并杀掉，而发布侧的在途守卫会因此拒绝该目标
 * 的一切新发布——比部署侧那次「PR check 变红、人工重触发」严重一个量级：这个发布
 * 目标从此发不出去。所以排空的等待对象必须同时包含发布 run，而不只是部署 run。
 * ------------------------------------------------------------------ */

/** 发布 run 里排空关心的最小形状（结构化取形，避免与 types.ts 的演进耦合）。 */
export interface DrainableReleaseRunSource {
  releaseId: string;
  status: string;
  branchId?: string;
  heartbeatAt?: string;
  startedAt?: string;
}

/** 把发布 run 归一成排空口径（打上 kind，让 `running` 走发布语义）。 */
export function toDrainableReleaseRuns(runs: readonly DrainableReleaseRunSource[]): DrainableRun[] {
  return runs.map((run) => ({
    id: run.releaseId,
    status: run.status,
    kind: 'release' as const,
    branchId: run.branchId,
    heartbeatAt: run.heartbeatAt,
    startedAt: run.startedAt,
  }));
}

/**
 * 排空的等待源：部署 + 发布。调用方（自更新重启前）应当用它组装 `listRuns`，
 * 少传一路就等于对那条生命周期不设防。
 */
export function collectDrainableRuns(sources: {
  deploymentRuns?: readonly DrainableRun[];
  releaseRuns?: readonly DrainableReleaseRunSource[];
}): DrainableRun[] {
  const deployments = (sources.deploymentRuns ?? []).map((run) => ({
    ...run,
    kind: run.kind ?? ('deployment' as const),
  }));
  return [...deployments, ...toDrainableReleaseRuns(sources.releaseRuns ?? [])];
}

/* ------------------------------------------------------------------ *
 * 排空窗口闸门（Codex 第三十六轮 P1）
 *
 * 只「等在途部署落地」是半个修复：排空最后一次轮询之后、进程真正退出之前仍有
 * 一段真空，这期间到达的 webhook / 手动部署会新建 run 并立刻被重启杀掉——正是
 * 排空要消灭的那个现象，只是把窗口从几分钟压到几秒。所以排空一开始就把部署入口
 * 关上：新请求当场收到 503 + Retry-After，是**明说的拒绝**，不是建到一半被腰斩
 * 的容器和一条要人工重触发的红灯。
 *
 * 闸门自带过期时间（fail-open）：重启若因任何原因没发生（spawn 失败、上层提前
 * 返回），闸门到点自动打开，绝不把部署永久锁死——同 disk-guard 的纪律。
 * ------------------------------------------------------------------ */

let drainGateUntilMs: number | null = null;
let drainGateOwnerActive: (() => boolean) | undefined;

/** 默认最长持闸时长：排空超时之外再留一段给 flush + 重启交接。 */
export const DRAIN_GATE_MAX_HOLD_MS = 10 * 60_000;

export function beginSelfUpdateDrain(nowMs: number, maxHoldMs = DRAIN_GATE_MAX_HOLD_MS, ownerActive?: () => boolean): void {
  drainGateUntilMs = nowMs + Math.max(0, maxHoldMs);
  drainGateOwnerActive = ownerActive;
}

/** 重启被放弃时显式开闸（正常路径不需要——进程直接没了）。 */
export function endSelfUpdateDrain(): void {
  drainGateUntilMs = null;
  drainGateOwnerActive = undefined;
}

export function isSelfUpdateDraining(nowMs: number): boolean {
  if (drainGateUntilMs === null) return false;
  if (drainGateOwnerActive?.()) return true; // 原维护票尚未收尾，时间流逝不能证明写者已停。
  if (nowMs >= drainGateUntilMs) {
    drainGateUntilMs = null; // 到点自动开闸
    return false;
  }
  return true;
}

/** 部署入口的拒绝理由；null = 放行。 */
export function selfUpdateDrainBlockReason(nowMs: number): string | null {
  if (!isSelfUpdateDraining(nowMs)) return null;
  return 'CDS 正在自更新重启，已暂停接受新的构建/部署请求（避免刚起的部署被重启腰斩）。重启通常在一分钟内完成，稍后重试即可；GitHub 侧可 push 新 commit 或在 PR 评论 /cds redeploy 重新触发。';
}

/**
 * 排空期间必须拒绝的「会产出写操作」的入口路径（相对 /api）。
 *
 * **唯一判定源**。这道闸最初只写在某一个 handler 里，后来提到 branches 路由器级；
 * 可生产发布是**另一个路由器**（createReleasesRouter）里的 /releases/*，从来不经过
 * branches 的中间件——于是排空最后一次轮询之后到重启之前，仍能开启一次新发布，
 * 然后被重启把 SSH 拦腰砍断，正是排空要消灭的那个现象（Codex PR #1273 P1）。
 * 逐 handler 打补丁会漏，逐 router 打补丁一样会漏；判定收敛到这里 + 挂到 app 级。
 */
export function isDrainBlockedPath(method: string, pathname: string): boolean {
  if (method === 'DELETE' && /^\/branches\/[^/]+\/?$/.test(pathname)) return true;
  if (method !== 'POST') return false;
  if (/^\/projects\/[^/]+\/branches\/(lifecycle-cleanup|[^/]+\/restore-archive)\/?$/.test(pathname)) return true;
  // 分支构建/部署
  if (/^\/branches\/[^/]+\/(deploy(\/[^/]+)?|force-rebuild\/[^/]+)\/?$/.test(pathname)) return true;
  if (/^\/branches\/[^/]+\/(restart|reset|recover-runtime|database-init\/run)\/?$/.test(pathname)) return true;
  if (/^\/releases\/batches\/[^/]+\/(start|targets\/[^/]+\/(retry|rollback))\/?$/.test(pathname)) return true;
  // 生产发布：发起 / 回滚 / 重试 —— 三个都会真的往目标机器跑 SSH
  if (/^\/releases\/branches\/[^/]+\/runs\/?$/.test(pathname)) return true;
  if (/^\/releases\/runs\/[^/]+\/(rollback|retry)\/?$/.test(pathname)) return true;
  return false;
}

export interface DrainOutcome {
  /** 是否等到了全部落地（false = 取消重启）。 */
  drained: boolean;
  /** 等待耗时（毫秒）。 */
  waitedMs: number;
  /** 放弃时仍在途的 run id（如实记录，绝不静默）。 */
  remaining: string[];
  /** 展示数不参与重启判断。 */
  remainingOperations?: number;
  /** 一开始就没有在途 run 时为 true（未真正等待）。 */
  skipped: boolean;
}

export interface DrainDeps {
  listRuns: () => readonly DrainableRun[];
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  pollIntervalMs?: number;
  onWait?: (pending: DrainableRun[], waitedMs: number) => void | Promise<void>;
  onIdle?: () => void;
}

/**
 * 等在途部署落地，或等到超时。
 *
 * 超时必须拒绝重启，带出仍在途的操作，交由调用方记录取消原因。
 */
export async function drainInFlightDeploys(deps: DrainDeps): Promise<DrainOutcome> {
  const started = deps.now();
  const poll = Math.max(200, deps.pollIntervalMs ?? 2_000);
  let pending = pendingRunsToDrain(deps.listRuns(), deps.now());
  if (pending.length === 0) {
    deps.onIdle?.();
    return { drained: true, waitedMs: 0, remaining: [], skipped: true };
  }
  for (;;) {
    const waited = deps.now() - started;
    if (pending.length === 0) {
      deps.onIdle?.();
      return { drained: true, waitedMs: waited, remaining: [], skipped: false };
    }
    if (waited >= deps.timeoutMs) {
      return { drained: false, waitedMs: waited, remaining: pending.map((r) => r.id),
        remainingOperations: summarizeDrain(pending).operations, skipped: false };
    }
    await deps.onWait?.(pending, waited);
    const remainingMs = deps.timeoutMs - (deps.now() - started);
    if (remainingMs > 0) await deps.sleep(Math.min(poll, remainingMs));
    pending = pendingRunsToDrain(deps.listRuns(), deps.now());
  }
}
