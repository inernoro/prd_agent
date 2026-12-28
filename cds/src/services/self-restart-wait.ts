/*
 * 自更新 / 自重启的「重启前等待」状态，以及 restartStatus 的唯一判定。
 *
 * 2026-09-16 两次自更新看起来「没换进程」：记录写着 success、cdscli 报 restarted:true、
 * self status 说 incomplete——其实都在等在途部署排空（最多 5 分钟），只是这段等待
 * 对谁都不可见：SSE 没有事件、状态接口没有字段、记录早就写成了 success。
 * 于是人看到的是「成功了但没重启」，去手动再重启一次，结果也在等同一道闸。
 *
 * 这里把等待做成一个显式状态：谁在等、等了多久、最多等多久、在等哪几个 run。
 * restartStatus 的判定只在这一个函数里（形状 3：判据不分裂）：
 *   有 activeSelfUpdate 或正在等待 → pending
 *   上一条记录 success 且需要重启 → 看新进程是否晚于记录时刻 → completed / incomplete
 *   其它 → not_required
 */

import type { DrainableRun } from './deploy-drain.js';
import type { QueuedPhase } from './deployment-admission.js';

export type RestartWaitPhase = 'draining-deploys' | 'flushing' | 'spawning';

export interface RestartWaitState {
  source: string;
  phase: RestartWaitPhase;
  since: number;
  waitedMs: number;
  timeoutMs: number;
  pendingRuns: string[];
  progress?: DrainProgress;
  blockers?: string[];
}

type BlockingWork = Pick<DrainableRun, 'id' | 'branchId' | 'kind' | 'operationId' | 'operationGeneration'>;

export interface DrainProgress {
  heldWebhooks?: number;
  operations: number;
  startMemory?: {
    operations: number; services: number; unknown: number;
    availableMB: number | null; minRequiredMB: number; earliestDeadline: number;
  };
}

/** 仅合并同分支、同操作、同代次的一对记录。所有原始 ID 仍参与排空。 */
export function summarizeDrain(pending: readonly BlockingWork[], starts: readonly QueuedPhase[] = [], timeout = 0): DrainProgress {
  const identity = (r: { branchId?: string; operationId?: string | null; operationGeneration?: number }) =>
    r.branchId && r.operationId && Number.isSafeInteger(r.operationGeneration) && r.operationGeneration! > 0
      ? JSON.stringify([r.branchId, r.operationId, r.operationGeneration]) : undefined;
  const keys = new Set<string>(), pairs = new Set<string>();
  let operations = pending.length;
  for (const r of pending) {
    const key = identity(r);
    if (!key || r.kind === 'release') continue;
    keys.add(key);
    if (r.kind === 'deployment') pairs.add(key);
  }
  for (const r of pending) {
    const key = identity(r);
    if (!r.kind && key && r.id === `operation:${r.operationId}` && pairs.delete(key)) operations--;
  }
  const affected = new Set<string>();
  let startMemory: DrainProgress['startMemory'];
  for (const r of starts) {
    const key = identity(r);
    if (!key || !keys.has(key) || r.reason !== 'memory-headroom' || !r.memory) continue;
    affected.add(key);
    const m = r.memory;
    startMemory ??= { operations: 0, services: 0, unknown: 0, availableMB: null,
      minRequiredMB: m.requiredMB, earliestDeadline: r.enqueuedAt + timeout };
    startMemory.services++;
    startMemory.operations = affected.size;
    if (m.availableMB === null) startMemory.unknown++;
    else startMemory.availableMB = Math.floor(Math.min(startMemory.availableMB ?? m.availableMB, m.availableMB));
    startMemory.minRequiredMB = Math.ceil(Math.min(startMemory.minRequiredMB, m.requiredMB));
    startMemory.earliestDeadline = Math.min(startMemory.earliestDeadline, r.enqueuedAt + timeout);
  }
  return startMemory ? { operations, startMemory } : { operations };
}

function describeStartMemory(w: RestartWaitState): string {
  const m = w.progress?.startMemory;
  if (!m) return '';
  const remaining = Math.max(0, Math.ceil((m.earliestDeadline - w.since - w.waitedMs) / 1000));
  const available = m.availableMB === null ? '' : `预算内可用 ${m.availableMB} MB，`;
  const unknown = m.unknown ? `${m.unknown} 项缺少采样，` : '';
  return `其中 ${m.operations} 个操作的 ${m.services} 个服务等待启动内存，${unknown}${available}单项至少需要 ${m.minRequiredMB} MB，最早一项还可等 ${remaining} 秒。`;
}

let current: RestartWaitState | null = null;

export function setRestartWait(state: RestartWaitState | null): void {
  current = state;
}

export function getRestartWait(): RestartWaitState | null {
  return current;
}

export type RestartStatus = 'not_required' | 'pending' | 'completed' | 'incomplete';

/**
 * 不换进程的更新档位（types.ts 的 updateMode 里注明「daemon 不重启 / 完全 noop / 啥都没做」那几档）。
 * 记录写着 success 却不该等重启的，只有这几种；漏一种就会让 self-status 永远 incomplete、
 * 等重启的客户端最后报假失败（Codex #1543 P2：之前只豁免了 web-only，doc-only 落网）。
 * cdscli 里有一份同名清单，守卫测试保证两边一致。
 */
export const NO_RESTART_UPDATE_MODES = ['web-only', 'doc-only', 'noOp'] as const;

export function isNoRestartUpdateMode(mode: string | undefined): boolean {
  return mode !== undefined && (NO_RESTART_UPDATE_MODES as readonly string[]).includes(mode);
}

export interface RestartStatusInput {
  activeSelfUpdate: unknown;
  restartWait: RestartWaitState | null;
  /** noOp：存量记录只带 `noOp: true` 不带 updateMode（force-sync 的老写法），也要认 */
  lastSelfUpdate: { status?: string; updateMode?: string; ts?: string; noOp?: boolean } | null;
  daemonReadyAt: string | null;
  pidStartedAt: string | null;
}

/**
 * 重启「已确认」= 当前正在跑的进程确实是这次更新之后才起来的。两个独立信号任一成立即可：
 *   1) daemonReadyAt：新进程 listen 后盖戳，但偶发不落盘；
 *   2) pidStartedAt：进程模块加载即盖戳，无条件可靠，作为权威兜底。
 * 二者皆早于 / 缺失才判 incomplete（更新成功但进程没换 = 真的没重启）。
 */
export function resolveRestartStatus(input: RestartStatusInput): RestartStatus {
  if (input.activeSelfUpdate || input.restartWait) return 'pending';
  const last = input.lastSelfUpdate;
  // deferred：更新已接受但推迟执行（等窗口），重启还没轮到——是 pending 不是 not_required。
  if (last?.status === 'deferred') return 'pending';
  if (!last || last.status !== 'success' || isNoRestartUpdateMode(last.updateMode) || last.noOp === true) return 'not_required';
  const updateMs = last.ts ? Date.parse(last.ts) : Number.NaN;
  const readyMs = input.daemonReadyAt ? Date.parse(input.daemonReadyAt) : Number.NaN;
  const pidMs = input.pidStartedAt ? Date.parse(input.pidStartedAt) : Number.NaN;
  const confirmedByDaemon = Number.isFinite(readyMs) && Number.isFinite(updateMs) && readyMs >= updateMs;
  const confirmedByPid = Number.isFinite(pidMs) && Number.isFinite(updateMs) && pidMs >= updateMs;
  return confirmedByDaemon || confirmedByPid ? 'completed' : 'incomplete';
}

/** 给人读的一句话：在等谁、等了多久、最多等多久。 */
export function describeRestartWait(w: RestartWaitState): string {
  const waited = Math.round(w.waitedMs / 1000);
  if (w.phase === 'draining-deploys') {
    const maxSeconds = Math.ceil(w.timeoutMs / 1000);
    const maximum = maxSeconds >= 60 && maxSeconds % 60 === 0 ? `${maxSeconds / 60} 分钟` : `${maxSeconds} 秒`;
    const held = w.progress?.heldWebhooks
      ? `另有 ${w.progress.heldWebhooks} 笔同分支推送已保存，内存恢复或本次更新结束后再检查。` : '';
    const tasks = w.blockers?.length ? `（${w.blockers.join('、')}）` : '';
    return `等待安全重启。等待 ${w.progress?.operations ?? w.pendingRuns.length} 个操作结束${tasks}，已等 ${waited} 秒。${describeStartMemory(w)}${held}本次最多等待 ${maximum}，操作结束后继续，超时则结束本次更新。`;
  }
  if (w.phase === 'flushing') return `在途操作已结束，正在完成更新与状态落盘（已等 ${waited}s），随后换进程`;
  return `正在换进程（已等 ${waited}s），几秒内旧进程退出、新进程接手`;
}
