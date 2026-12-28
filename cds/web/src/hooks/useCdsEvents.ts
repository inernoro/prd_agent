/*
 * useCdsEvents — 单例 EventSource 全局共享 + 前端状态机
 *
 * 设计目标(对齐目标文档第 3 / 5 / 6 节):
 *   - 整个浏览器 tab 共用一条通知流(HTTP/1.1 分支页可复用所有者的连接),所有
 *     组件订阅同一个 store。GlobalUpdateBadge + MaintenanceTab + 任何其他
 *     需要 self-update 状态的组件共享。
 *   - 提供明确的状态机:idle / connecting / connected / degraded /
 *     refreshing / updating / disconnected / error
 *   - 单次 SSE 断开不显示 "CDS 不可达",连续断开(>= 3 次)才进 disconnected
 *   - 无有效首帧、心跳中断或网络错误后按退避策略恢复
 *   - degraded 显示黄警告,不清空 lastKnownGood,继续展示
 *
 * 不做的事:
 *   - 不再各组件自行调 /api/self-status?probe=remote(改由本 hook 在需要时
 *     POST /api/self-refresh)
 *   - 不再 setInterval 轮询。心跳由后端 25s 一条 heartbeat 决定健康。
 */

import { useSyncExternalStore } from 'react';
import { apiUrl } from '@/lib/api';
import { observeExperienceStream, type StreamStart, type StreamInterrupt } from '@/lib/experience-diagnostics';
import { watchStreamDeadline } from '@/lib/streamDeadline';
import { reconnectDelayMs } from '@/lib/cdsReconnectPolicy';

// 与后端 cds-events-bus.ts 的 CdsEventType 对应
export type CdsEventType =
  | 'self.status'
  | 'self.refresh.started'
  | 'self.refresh.done'
  | 'self.refresh.failed'
  | 'self.update.started'
  | 'self.update.step'
  | 'self.update.done'
  | 'self.update.failed'
  // 2026-05-28:agent 导入审批 + infra flap 告警
  | 'pending-import.created'
  | 'pending-import.decided'
  | 'pending-import.count'
  // 2026-06-04:被动授权 — agent 授权申请事件(右下角审批盒实时刷新)
  | 'access-request.created'
  | 'access-request.decided'
  | 'access-request.count'
  | 'access-request.progress'
  // 2026-05-29:operator 审批请求事件(审批弹窗实时刷新)
  | 'operator.request.created'
  | 'operator.request.approved'
  | 'operator.request.rejected'
  | 'operator.request.log'
  | 'operator.request.completed'
  | 'operator.request.failed'
  | 'infra.flap.circuit-breaker'
  // 2026-06-11:Agent 请求观测台 — 会话活动事件(创建/状态翻转/收发节点)
  | 'agent-session.activity'
  // 2026-07-29:服务端站内信账本记下一条新通知(右上角铃铛实时亮)
  | 'notice.created'
  | 'heartbeat';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'refreshing'
  | 'updating'
  | 'disconnected'
  | 'error';

export interface CdsEventEnvelope<T = unknown> {
  type: CdsEventType;
  ts: string;
  jobId?: string;
  data: T;
}

/** 与后端 SelfStatusSnapshot 对齐(松散类型,允许字段渐进式扩展) */
export interface SelfStatusSnapshot {
  currentBranch: string;
  detachedHead?: boolean;
  recommendedBranch?: string;
  headSha: string;
  headIso?: string;
  webBuildSha?: string;
  webBuildError?: string;
  runningPid?: number;
  pidStartedAt?: string | null;
  restartStatus?: 'not_required' | 'pending' | 'completed' | 'incomplete';
  restartWait?: unknown;
  activeSelfUpdate?: unknown;
  lastSelfUpdate?: unknown;
  selfUpdateHistory?: unknown[];
  remoteAheadCount?: number;
  localAheadCount?: number;
  remoteAheadSubjects?: unknown[];
  remoteBranches?: Array<{
    name: string;
    committerDate: string;
    commitHash: string;
    subject: string;
    cdsTouched: boolean;
  }>;
  fetchOk?: boolean;
  fetchError?: string;
  bundleStale?: boolean;
  bundleFreshness?: unknown;
  systemdUnitDrift?: unknown;
  daemonReadyAt?: string | null;
  lastRefreshAt?: string | null;
  lastRefreshDurationMs?: number | null;
  lastRefreshTrigger?: string | null;
  lastError?: string | null;
  degraded?: {
    degraded: boolean;
    reason: string;
    message: string;
  } | null;
  cachedAt?: string;
}

interface StoreState {
  /** 当前 EventSource 连接状态(基础态:idle/connecting/connected/disconnected/error) */
  connection: ConnectionState;
  /** snapshot — 永远是后端权威数据。degraded 不清空它,UI 用 degraded 标志决定渲染色 */
  snapshot: SelfStatusSnapshot | null;
  /** 最近一次成功 snapshot(degraded 时回退展示) */
  lastKnownGood: SelfStatusSnapshot | null;
  /** 当前正在跑的 refresh job(null = 没在跑) */
  refreshing: { jobId: string; trigger: string; startedAt: string } | null;
  /** 当前正在跑的 self-update job(null = 没在跑) */
  updating: { startedAt: string; branch?: string; step?: string } | null;
  /** 最近收到 heartbeat 的时间(检测连接是否真的活着) */
  lastHeartbeatAt: string | null;
  /** 2026-05-28:agent 导入审批事件的最新 envelope(组件用 ts 触发刷新) */
  lastPendingImportEvent: { type: 'created' | 'decided' | 'count'; ts: string; pendingCount?: number; importId?: string } | null;
  /** 2026-05-28:infra flap 熔断告警(组件展示右下角 toast) */
  lastFlapEvent: { containerName: string; restartCount: number; message: string; ts: string } | null;
  /** 2026-06-04:被动授权 — agent 授权申请事件的最新 envelope(右下角审批盒据此刷新) */
  lastAccessRequestEvent: { type: 'created' | 'decided' | 'count' | 'progress'; ts: string; pendingCount?: number; requestId?: string } | null;
  /** 2026-05-29:operator 审批请求事件(审批弹窗据此实时刷新,不再等 25s heartbeat) */
  lastOperatorRequestEvent: {
    type: 'created' | 'approved' | 'rejected' | 'log' | 'completed' | 'failed';
    ts: string;
    requestId?: string;
  } | null;
  /** 2026-06-11:Agent 请求活动事件的最新 envelope(观测台据此静默刷新列表) */
  lastAgentActivityEvent: {
    ts: string;
    projectId?: string;
    sessionId?: string;
    eventType?: string;
    status?: string;
  } | null;
  /**
   * 2026-07-29:服务端站内信账本新记了一条(右上角铃铛据此实时增量插入)。
   * 只带 ts + 最小标识,通知正文由 SiteNoticeInbox 自己从 GET /api/notices 拉——
   * 账本是服务端权威,前端不做第二份归并。
   */
  lastNoticeEvent: { ts: string; id?: string; dedupeKey?: string } | null;
  /** 连续失败次数(用于退避 + 是否进 disconnected) */
  consecutiveErrors: number;
  /** 最近一次错误 */
  lastError: string | null;
  /** 连续断线首次被确认的时刻；连通后清空。 */
  disconnectedAt: string | null;
  /** 下一次后台自动重连时间；用于 UI 如实展示恢复节奏。 */
  nextReconnectAt: string | null;
}

const INITIAL_STATE: StoreState = {
  connection: 'idle',
  snapshot: null,
  lastKnownGood: null,
  refreshing: null,
  updating: null,
  lastHeartbeatAt: null,
  lastPendingImportEvent: null,
  lastFlapEvent: null,
  lastAccessRequestEvent: null,
  lastOperatorRequestEvent: null,
  lastAgentActivityEvent: null,
  lastNoticeEvent: null,
  consecutiveErrors: 0,
  lastError: null,
  disconnectedAt: null,
  nextReconnectAt: null,
};

// ── 单例 store ──────────────────────────────────────────────────────
let state: StoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
let eventSource: EventSource | null = null;
// The branch page owns its socket and its error/reconnect policy.
let borrowed = false;
let stopStreamExperience: (() => void) | null = null;
let reconnectTimer: number | null = null;
let connectAttempt = 0;
let stopped = false; // 用户调用 stop() 后置 true,不再自动重连
let recoveryListenersAttached = false;
let pageAway = false;

function emit(): void {
  for (const l of listeners) l();
}

function setState(partial: Partial<StoreState>): void {
  state = { ...state, ...partial };
  emit();
}

function derivedConnection(): ConnectionState {
  if (stopped) return 'idle';
  // 优先 updating / refreshing(代表"正在做事")
  if (state.updating) return 'updating';
  if (state.refreshing) return 'refreshing';
  if (state.connection === 'disconnected' || state.connection === 'error') return state.connection;
  // 重连尝试会临时把基础态设为 connecting，但真正 onopen 前仍属于不可达。
  if (state.disconnectedAt && state.connection !== 'connected') return 'disconnected';
  // degraded 优先级低于 connecting/error,但高于 connected
  if (state.snapshot?.degraded && state.connection === 'connected') return 'degraded';
  return state.connection;
}

// ── 连接管理 ─────────────────────────────────────────────────────────
// 注册所有事件类型
const types: CdsEventType[] = [
  'self.status',
  'self.refresh.started',
  'self.refresh.done',
  'self.refresh.failed',
  'self.update.started',
  'self.update.step',
  'self.update.done',
  'self.update.failed',
  'pending-import.created',
  'pending-import.decided',
  'pending-import.count',
  'access-request.created',
  'access-request.decided',
  'access-request.count',
  'access-request.progress',
  // Codex review(PR #684, P2):后端发 operator.request.* 时审批弹窗要实时反应,
  // 此前只注册到 heartbeat → 审批请求最多隐身 25s。
  'operator.request.created',
  'operator.request.approved',
  'operator.request.rejected',
  'operator.request.log',
  'operator.request.completed',
  'operator.request.failed',
  'infra.flap.circuit-breaker',
  // 2026-06-11:Agent 请求观测台实时行内更新
  'agent-session.activity',
  // 2026-07-29:站内信。**联合类型加了这里不加等于没加** —— EventSource 只把
  // 已 addEventListener 的类型派发出去,漏注册的最多靠 25s 心跳隐身通过
  // (operator.request.* 栽过同款,见上面 PR #684 注释)。守卫测试断言两处都有。
  'notice.created',
  'heartbeat',
];

function markConnected(): void {
  connectAttempt = 0;
  setState({
    connection: 'connected',
    consecutiveErrors: 0,
    lastError: null,
    disconnectedAt: null,
    nextReconnectAt: null,
  });
}

// Keep /cds-events until an authenticated branch stream supplies an actual status
// snapshot. Older hosts and incomplete handshakes keep the independent feed.
export function followBranchConsole(source: EventSource, onSilent: () => void): () => void {
  let deadline: ReturnType<typeof watchStreamDeadline> | undefined;
  const receive = (raw: Event) => {
    let envelope: CdsEventEnvelope;
    try { envelope = JSON.parse((raw as MessageEvent).data); } catch { return; }
    if (!envelope || typeof envelope.ts !== 'string' || !types.includes(envelope.type)) return;
    if (!deadline) {
      const snapshot = envelope.data as Partial<SelfStatusSnapshot> | null;
      if (stopped || pageAway || envelope.type !== 'self.status' || typeof snapshot?.headSha !== 'string'
          || typeof snapshot.currentBranch !== 'string') return;
      closeConnection();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      eventSource = source;
      borrowed = true;
      deadline = watchStreamDeadline(onSilent);
      stopStreamExperience = detach;
      markConnected();
    }
    if (eventSource !== source) return;
    deadline.statusFrame();
    routeEvent(envelope.type, envelope);
  };
  function detach() {
    deadline?.stop();
    source.removeEventListener('cds.global', receive);
  }
  source.addEventListener('cds.global', receive);
  return () => {
    detach();
    if (eventSource !== source) return;
    closeConnection();
    reconnectNow();
  };
}

function openConnection(reason: StreamStart = 'initial'): void {
  if (typeof window === 'undefined') return;
  if (eventSource || stopped || pageAway || reconnectTimer !== null) return;

  setState({ connection: 'connecting', lastError: null });

  const diagnostics = observeExperienceStream(apiUrl('/api/cds-events'), reason);
  const url = diagnostics.url;
  let es: EventSource;
  try {
    es = new EventSource(url, { withCredentials: true });
  } catch (err) {
    diagnostics.error();
    handleFatalError(err as Error);
    return;
  }
  eventSource = es;
  let confirmed = false;
  const fail = (cause: StreamInterrupt) => {
    if (eventSource !== es) return;
    diagnostics.error(cause);
    onError(cause);
  };
  const deadline = watchStreamDeadline(() => fail(confirmed ? 'heartbeat-timeout' : 'first-frame-timeout'));
  stopStreamExperience = () => { deadline.stop(); diagnostics.stop(); };

  const confirmConnection = (): void => {
    deadline.statusFrame();
    if (confirmed) return;
    confirmed = true;
    markConnected();
  };

  const handleEvent = (type: CdsEventType, raw: MessageEvent): void => {
    if (eventSource !== es) return;
    let envelope: CdsEventEnvelope;
    try {
      envelope = diagnostics.frame(raw.data, () => JSON.parse(raw.data) as CdsEventEnvelope);
    } catch {
      return;
    }
    if (!envelope || typeof envelope.ts !== 'string') return;
    confirmConnection();
    routeEvent(type, envelope);
  };

  es.onopen = diagnostics.open;
  es.onerror = () => fail('transport');

  for (const type of types) {
    es.addEventListener(type, (evt) => handleEvent(type, evt as MessageEvent));
  }
}

function routeEvent(type: CdsEventType, envelope: CdsEventEnvelope): void {
  switch (type) {
    case 'self.status': {
      const snapshot = envelope.data as SelfStatusSnapshot;
      const next: Partial<StoreState> = { snapshot };
      if (snapshot && !snapshot.degraded) {
        next.lastKnownGood = snapshot;
      }
      setState(next);
      break;
    }
    case 'self.refresh.started': {
      const data = envelope.data as { jobId?: string; trigger?: string };
      setState({
        refreshing: {
          jobId: envelope.jobId ?? data.jobId ?? '',
          trigger: data.trigger ?? 'manual',
          startedAt: envelope.ts,
        },
      });
      break;
    }
    case 'self.refresh.done':
    case 'self.refresh.failed': {
      setState({ refreshing: null });
      if (type === 'self.refresh.failed') {
        const data = envelope.data as { error?: string };
        setState({ lastError: data.error ?? 'refresh failed' });
      }
      break;
    }
    case 'self.update.started': {
      const data = envelope.data as { startedAt?: string; branch?: string; step?: string };
      setState({
        updating: {
          startedAt: data.startedAt ?? envelope.ts,
          branch: data.branch,
          step: data.step,
        },
      });
      break;
    }
    case 'self.update.step': {
      const data = envelope.data as { step?: string };
      if (state.updating) {
        setState({ updating: { ...state.updating, step: data.step } });
      }
      break;
    }
    case 'self.update.done':
    case 'self.update.failed': {
      setState({ updating: null });
      if (type === 'self.update.failed') {
        const data = envelope.data as { status?: string };
        setState({ lastError: `self-update ${data.status ?? 'failed'}` });
      }
      break;
    }
    case 'pending-import.created':
    case 'pending-import.decided':
    case 'pending-import.count': {
      const data = (envelope.data || {}) as { pendingCount?: number; importId?: string };
      const evtType = type === 'pending-import.created' ? 'created'
        : type === 'pending-import.decided' ? 'decided' : 'count';
      setState({
        lastPendingImportEvent: {
          type: evtType,
          ts: envelope.ts,
          pendingCount: data.pendingCount,
          importId: data.importId,
        },
      });
      break;
    }
    case 'access-request.created':
    case 'access-request.decided':
    case 'access-request.progress':
    case 'access-request.count': {
      const data = (envelope.data || {}) as { pendingCount?: number; requestId?: string };
      const evtType = type === 'access-request.created' ? 'created'
        : type === 'access-request.decided' ? 'decided'
          : type === 'access-request.progress' ? 'progress' : 'count';
      setState({
        lastAccessRequestEvent: {
          type: evtType,
          ts: envelope.ts,
          pendingCount: data.pendingCount,
          requestId: data.requestId,
        },
      });
      break;
    }
    case 'operator.request.created':
    case 'operator.request.approved':
    case 'operator.request.rejected':
    case 'operator.request.log':
    case 'operator.request.completed':
    case 'operator.request.failed': {
      const data = (envelope.data || {}) as { requestId?: string; id?: string };
      const evtType = type.slice('operator.request.'.length) as
        'created' | 'approved' | 'rejected' | 'log' | 'completed' | 'failed';
      setState({
        lastOperatorRequestEvent: {
          type: evtType,
          ts: envelope.ts,
          requestId: data.requestId ?? data.id,
        },
      });
      break;
    }
    case 'agent-session.activity': {
      const data = (envelope.data || {}) as {
        projectId?: string; sessionId?: string; eventType?: string; status?: string;
      };
      setState({
        lastAgentActivityEvent: {
          ts: envelope.ts,
          projectId: data.projectId,
          sessionId: data.sessionId,
          eventType: data.eventType,
          status: data.status,
        },
      });
      break;
    }
    case 'notice.created': {
      const data = (envelope.data || {}) as { id?: string; dedupeKey?: string };
      setState({
        lastNoticeEvent: { ts: envelope.ts, id: data.id, dedupeKey: data.dedupeKey },
      });
      break;
    }
    case 'infra.flap.circuit-breaker': {
      const data = (envelope.data || {}) as { containerName?: string; restartCount?: number; message?: string };
      setState({
        lastFlapEvent: {
          containerName: String(data.containerName || ''),
          restartCount: Number(data.restartCount || 0),
          message: String(data.message || ''),
          ts: envelope.ts,
        },
      });
      break;
    }
    case 'heartbeat': {
      setState({ lastHeartbeatAt: envelope.ts });
      break;
    }
  }
}

function onError(cause: StreamInterrupt): void {
  // EventSource 的 error 事件不带 HTTP 状态码,只能凭 readyState 区分。
  // 关键:浏览器内置在收到非 2xx(包括 Cloudflare 400)后会**自动**每 ~3s
  // 重连。如果不主动 close,浏览器会无限重试,DevTools 中堆出大量 400 红条。
  // 用户反馈 2026-05-28:快速切换左侧 Projects/Settings 时 cds-events 出现
  // 大量 400 — 根因就是这条浏览器原生重试。修复:第一次 onerror 就 close,
  // 切到我们自己控制的 exponential backoff。
  if (!eventSource) return;
  const next = state.consecutiveErrors + 1;
  setState({ consecutiveErrors: next });
  maybeFlagDisconnected();
  // 立刻 close 阻止浏览器内置重试 — 后续是否再连由 scheduleReconnect 决定。
  // CLOSED 表示浏览器已经主动关了,这种情况也跟着清理 + 重连。
  closeConnection();
  scheduleReconnect(cause);
}

function handleFatalError(err: Error): void {
  setState({
    connection: 'error',
    lastError: err.message,
    consecutiveErrors: state.consecutiveErrors + 1,
  });
}

function closeConnection(): void {
  stopStreamExperience?.();
  stopStreamExperience = null;
  if (eventSource && !borrowed) {
    try { eventSource.close(); } catch { /* tolerate */ }
  }
  eventSource = null;
  borrowed = false;
}

function maybeFlagDisconnected(): void {
  // 连续断开 >= 3 次才显示 "CDS 不可达",对应目标文档第 5 节
  if (state.consecutiveErrors >= 3 && state.connection !== 'disconnected') {
    setState({
      connection: 'disconnected',
      disconnectedAt: state.disconnectedAt ?? new Date().toISOString(),
    });
  }
}

function scheduleReconnect(cause: StreamInterrupt): void {
  if (stopped || pageAway || reconnectTimer != null) return;
  connectAttempt += 1;
  // 前三次 5s/10s/20s 快速恢复，之后每分钟持续探测。过去三次后永久停止，
  // 导致后端恢复了页面仍卡几个小时，只能靠用户点击；这里改为真正的自动恢复。
  const delay = reconnectDelayMs(connectAttempt);
  setState({ nextReconnectAt: new Date(Date.now() + delay).toISOString() });
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    openConnection(cause);
  }, delay);
}

function reconnectNow(trigger?: Event | 'resume'): void {
  if (stopped || pageAway || eventSource) return;
  if (reconnectTimer != null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connectAttempt = 0;
  setState({ nextReconnectAt: null });
  openConnection(trigger === 'resume' ? 'resume' : trigger?.type === 'online' ? 'online' : 'resubscribe');
}

function reconnectWhenVisible(): void {
  if (document.visibilityState === 'visible') reconnectNow('resume');
}

function leavePage(): void {
  pageAway = true;
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  // Only the branch page may stop a shared HTTP/1.1 socket. A hand-off
  // during navigation must not reopen a dedicated feed on the old page.
  if (!borrowed) closeConnection();
}

function returnToPage(): void {
  if (!pageAway) return;
  pageAway = false;
  if (listeners.size) reconnectNow('resume');
}

function attachRecoveryListeners(): void {
  if (recoveryListenersAttached || typeof window === 'undefined') return;
  recoveryListenersAttached = true;
  window.addEventListener('online', reconnectNow);
  window.addEventListener('pagehide', leavePage);
  window.addEventListener('pageshow', returnToPage);
  document.addEventListener('visibilitychange', reconnectWhenVisible);
}

// ── 公开 API ────────────────────────────────────────────────────────
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    stopped = false;
    attachRecoveryListeners();
  }
  // Route mounts share the same connection and pending retry. Strict Mode
  // may temporarily remove the last listener without leaving the document.
  openConnection();
  return () => { listeners.delete(listener); };
}

function getSnapshot(): StoreState {
  return state;
}

/** 触发一次 refresh(POST /api/self-refresh,202 + jobId)。重复点击同时间窗口内复用同一 job。
 * 副作用:若当前 SSE 已 disconnected/error,顺手强制重连一次(用户点击 = 明确意图)。*/
export async function requestRefresh(trigger: 'manual' | 'webhook' = 'manual'): Promise<void> {
  // 如果 SSE 已挂了,趁用户点击的机会重置 backoff 计数器并重连
  if (state.connection === 'disconnected' || state.connection === 'error') {
    if (reconnectTimer != null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    connectAttempt = 0;
    setState({ consecutiveErrors: 0, lastError: null, nextReconnectAt: null });
    closeConnection();
    openConnection();
  }
  try {
    const res = await fetch(apiUrl('/api/self-refresh'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trigger }),
    });
    if (!res.ok && res.status !== 202) {
      const text = await res.text().catch(() => '');
      throw new Error(`self-refresh ${res.status}: ${text.slice(0, 200)}`);
    }
    // refreshing 状态由 SSE 的 self.refresh.started 事件接管
  } catch (err) {
    setState({ lastError: (err as Error).message });
    throw err;
  }
}

/** 兼容老组件:返回派生的 connection 状态(含 refreshing/updating/degraded) */
export interface UseCdsEventsResult extends StoreState {
  effectiveConnection: ConnectionState;
  requestRefresh: typeof requestRefresh;
}

const noSubscription = () => () => {};
const idleSnapshot = () => INITIAL_STATE;

export function useCdsEvents(enabled = true): UseCdsEventsResult {
  const read = enabled ? getSnapshot : idleSnapshot;
  const snapshot = useSyncExternalStore(enabled ? subscribe : noSubscription, read, read);
  return {
    ...snapshot,
    effectiveConnection: enabled ? derivedConnection() : 'idle',
    requestRefresh,
  };
}

// 测试用 — 仅 dev 调用
export function _resetForTests(): void {
  closeConnection();
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connectAttempt = 0;
  stopped = false;
  pageAway = false;
  if (recoveryListenersAttached && typeof window !== 'undefined') {
    window.removeEventListener('online', reconnectNow);
    window.removeEventListener('pagehide', leavePage);
    window.removeEventListener('pageshow', returnToPage);
    document.removeEventListener('visibilitychange', reconnectWhenVisible);
    recoveryListenersAttached = false;
  }
  state = INITIAL_STATE;
  listeners.clear();
}
