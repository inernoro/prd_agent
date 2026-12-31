/**
 * 发布单：一次发布 = 一个固定版本 + 若干环境 + 分波顺序（可带观察期、审批、定时）。
 *
 * 发布单只编排「谁先发、什么时候发」，真正的执行、检查、审批、版本钳制全部仍由
 * ReleaseService / ReleaseGovernanceService 完成。这里只放形状与纯推导，不碰存储和外部调用。
 */
export type ReleaseOrderTrigger = 'manual' | 'promote' | 'push' | 'schedule' | 'rollback' | 'retry';
export type ReleaseOrderItemState = 'queued' | 'awaiting-approval' | 'starting' | 'running'
  | 'success' | 'failed' | 'paused' | 'cancelled' | 'rejected';
export type ReleaseOrderWaveState = 'pending' | 'running' | 'observing' | 'done' | 'failed' | 'paused' | 'cancelled';
export type ReleaseOrderStatus = 'scheduled' | 'running' | 'awaiting-approval' | 'success' | 'failed' | 'partial' | 'cancelled';

export interface ReleaseOrderItem {
  targetId: string;
  targetName: string;
  state: ReleaseOrderItemState;
  runId?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** 关联的发布治理申请。审批状态的唯一来源是治理记录，这里只存引用。 */
  authorizationId?: string;
  /** 回滚单：要回到的那次成功发布。 */
  rollbackReleaseId?: string;
}

export interface ReleaseOrderWave {
  name: string;
  observeMin: number;
  startedAt?: string;
  observeUntil?: string;
  items: ReleaseOrderItem[];
}

export interface ReleaseOrderEvent { at: string; text: string; tone?: 'ok' | 'bad' | 'warn' }

export interface ReleaseOrder {
  id: string;
  number: number;
  projectId: string;
  commitSha: string;
  branchId: string;
  branchName: string;
  trigger: ReleaseOrderTrigger;
  createdBy: string;
  createdAt: string;
  note: string;
  sourceOrderId?: string;
  ruleId?: string;
  batchId?: string;
  /** 从别的入口（旧发布页、自动规则、批次）发起的发布补记的单，只跟踪结果，不由发布单派发。 */
  adopted?: boolean;
  idempotencyKey?: string;
  idempotencyFingerprint?: string;
  scheduledAt?: string;
  startedAt?: string;
  finishedAt?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  /** 后面的波次因失败或观察异常停下。 */
  haltedReason?: string;
  status: ReleaseOrderStatus;
  waves: ReleaseOrderWave[];
  events: ReleaseOrderEvent[];
}

const SETTLED: ReadonlySet<ReleaseOrderItemState> = new Set(['success', 'failed', 'paused', 'cancelled', 'rejected']);
const ENDED: ReadonlySet<ReleaseOrderStatus> = new Set(['success', 'failed', 'partial', 'cancelled']);

export const isReleaseOrderItemSettled = (item: Pick<ReleaseOrderItem, 'state'>): boolean => SETTLED.has(item.state);
export const isReleaseOrderEnded = (order: Pick<ReleaseOrder, 'status'>): boolean => ENDED.has(order.status);
export const releaseOrderItems = (order: Pick<ReleaseOrder, 'waves'>): ReleaseOrderItem[] => order.waves.flatMap(wave => wave.items);

/** 发布单状态只由各环境的状态推出，不单独维护第二份结论。 */
export function summarizeReleaseOrder(order: Pick<ReleaseOrder, 'waves' | 'scheduledAt' | 'startedAt' | 'cancelledAt'>): ReleaseOrderStatus {
  const states = releaseOrderItems(order).map(item => item.state);
  if (states.includes('running') || states.includes('starting')) return 'running';
  if (order.scheduledAt && !order.startedAt && !order.cancelledAt) return 'scheduled';
  if (states.includes('awaiting-approval')) return 'awaiting-approval';
  if (states.includes('queued')) return 'running';
  if (states.includes('failed')) return states.includes('success') ? 'partial' : 'failed';
  if (states.every(state => state === 'success')) return 'success';
  return states.includes('success') ? 'partial' : 'cancelled';
}

export function releaseOrderWaveState(order: Pick<ReleaseOrder, 'startedAt'>, wave: ReleaseOrderWave, now: number): ReleaseOrderWaveState {
  const states = wave.items.map(item => item.state);
  if (states.some(state => state === 'running' || state === 'starting')) return 'running';
  if (!wave.startedAt && !states.every(isSettledState)) return 'pending';
  if (states.includes('awaiting-approval') || states.includes('queued')) return 'running';
  if (states.includes('failed')) return 'failed';
  if (states.every(state => state === 'paused')) return 'paused';
  if (states.every(state => state === 'cancelled' || state === 'rejected' || state === 'paused')) return 'cancelled';
  if (wave.observeUntil && Date.parse(wave.observeUntil) > now) return 'observing';
  return 'done';
}
const isSettledState = (state: ReleaseOrderItemState): boolean => SETTLED.has(state);

/** 还没走完的发布单要保住它引用的分支，不能被自动清理。 */
export function releaseOrderProtectsInputs(order: Pick<ReleaseOrder, 'status'>): boolean { return !isReleaseOrderEnded(order); }

/** 显示用的人名：不把内部编号带给界面。 */
export function releaseActorName(actor?: string): string {
  if (!actor || actor === 'unknown') return '未知';
  if (actor.startsWith('user:')) {
    const raw = actor.split(':')[2] || '';
    try { return decodeURIComponent(raw) || '未知'; } catch { return raw || '未知'; }
  }
  if (actor.startsWith('ai:')) return '项目 Agent';
  if (actor.startsWith('system:scheduled-job:')) return '自动规则';
  return actor;
}
