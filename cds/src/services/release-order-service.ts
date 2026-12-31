/**
 * 发布单协调器：按波次派发、等审批、观察、定时。
 *
 * 只编排，不执行：每个环境仍走 ReleaseService.startRelease / startRollback，发布前检查、CI 核对、
 * 版本钳制、目标锁、生产审批一道不少。这里新增的规则只有四条：
 *   1. 同一波并行发，全部成功后观察 observeMin 分钟再进下一波；
 *   2. 任何一个环境失败，或观察期里健康检查变成不可用，后面的波次自动停下；
 *   3. 审批可以提前给，驳回只影响这一个环境；
 *   4. 停下只停没开始的，正在发的会发完（另有「连正在发的一起停」）。
 *
 * 重启：已经派发的执行由 ReleaseService 收割后按结果落账；派发途中断掉的标成失败、绝不自动重发；
 * 还没开始的波次继续按计划走。
 */
import crypto from 'node:crypto';
import type { ReleaseRun, ReleaseTarget } from '../types.js';
import {
  isReleaseOrderEnded, isReleaseOrderItemSettled, releaseActorName, releaseOrderItems, summarizeReleaseOrder,
  type ReleaseOrder, type ReleaseOrderItem, type ReleaseOrderTrigger,
} from '../domain/release-order.js';
import { isHotfixBranch } from '../domain/release-governance.js';
import type { ReleaseAuthorization } from '../domain/release-governance.js';
import { selfUpdateDrainBlockReason } from './deploy-drain.js';
import { readReleaseHealthSnapshot } from './release-health-snapshot.js';
import { isReleaseRunTerminal, isSuccessfulReleaseRun } from './release-retention.js';
import type { ReleaseService } from './release-service.js';
import type { ReleaseGovernanceService } from './release-governance.js';
import type { StateService } from './state.js';
import type { ReleaseOrderStore } from './release-order-store.js';
import { buildReleaseVersionIndex, type PreviewDomainConfig, type ReleasableVersion } from './release-version-source.js';

const FULL_SHA = /^[0-9a-f]{40}$/i;
const MINUTE = 60_000;
const APPROVAL_TTL_MS = 23 * 60 * MINUTE;
const MAX_SCHEDULE_MS = 30 * 24 * 60 * MINUTE;
const MAX_EVENTS = 80;
const TICK_MS = 1_000;
/** 报错原文可能很长，单子里只留够看懂的一段，完整内容在执行输出里。 */
const MAX_ERROR = 1_000;
const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

export class ReleaseOrderError extends Error {}

export interface CreateReleaseOrderInput {
  projectId: string;
  commitSha: string;
  waves: string[][];
  waveNames?: string[];
  observeMin?: number;
  scheduledAt?: string;
  note?: string;
  trigger: ReleaseOrderTrigger;
  sourceOrderId?: string;
  operator: string;
  idempotencyKey?: string;
}

type ReleasePort = Pick<ReleaseService, 'startRelease' | 'startRollback' | 'cancelRelease' | 'isTargetBusy' | 'onRunStarted'>;
type GovernancePort = Pick<ReleaseGovernanceService, 'request'>;

export class ReleaseOrderService {
  private timer: ReturnType<typeof setInterval> | undefined;
  /** 每张单同一时刻只有一次推进，避免一个环境被派发两次。 */
  private readonly advancing = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly submitting = new Map<string, Promise<void>>();

  constructor(private readonly state: StateService, readonly store: ReleaseOrderStore, private readonly releases: ReleasePort,
    private readonly governance: GovernancePort | undefined, private readonly config: PreviewDomainConfig = {},
    private readonly now: () => number = Date.now) {
    this.recoverInterruptedDispatch();
    releases.onRunStarted((run, orderId) => { try { if (orderId) this.linkRun(orderId, run); else this.adopt(run); } catch (error) { console.warn(`[release-order] 记录发布单失败: ${text(error)}`); } });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref?.();
  }
  /** 停止推进，并等手头这一步收尾：之后才能关存储，否则最后一次改动没地方落。 */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.advancing.values(), ...this.submitting.values()]);
  }

  async tick(): Promise<void> {
    await Promise.all(this.store.list().filter(order => !isReleaseOrderEnded(order)).map(order => this.advance(order.id)));
  }

  get(id: string): ReleaseOrder {
    const order = this.store.get(id);
    if (!order) throw new ReleaseOrderError('发布单不存在');
    return order;
  }

  /** 审批状态只从治理记录读，发布单不存副本。 */
  authorizationOf(item: Pick<ReleaseOrderItem, 'authorizationId'>): ReleaseAuthorization | undefined {
    return item.authorizationId ? this.state.getReleaseGovernance().authorizations[item.authorizationId] : undefined;
  }

  async create(input: CreateReleaseOrderInput): Promise<ReleaseOrder> {
    const waves = input.waves.map(wave => wave.filter(Boolean)).filter(wave => wave.length > 0);
    const ids = waves.flat();
    const observeMin = Math.trunc(Number(input.observeMin) || 0);
    const note = (input.note || '').trim().slice(0, 200);
    const fingerprint = JSON.stringify([input.commitSha, waves, observeMin, input.scheduledAt || '', input.trigger]);
    if (input.idempotencyKey !== undefined) {
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.idempotencyKey)) throw new ReleaseOrderError('请求标识需为 8 至 128 位字母、数字、短横线或下划线');
      const existing = this.store.list(input.projectId).find(order => order.idempotencyKey === input.idempotencyKey);
      if (existing) {
        if (existing.idempotencyFingerprint !== fingerprint) throw new ReleaseOrderError('同一请求标识不能更改版本或环境');
        return existing;
      }
    }
    if (!FULL_SHA.test(input.commitSha)) throw new ReleaseOrderError('请选择明确的版本');
    if (ids.length === 0) throw new ReleaseOrderError('至少选一个环境');
    if (ids.length > 30 || new Set(ids).size !== ids.length) throw new ReleaseOrderError('一次最多 30 个环境，且每个环境只能出现一次');
    if (observeMin < 0 || observeMin > 24 * 60) throw new ReleaseOrderError('观察期须在 0 到 1440 分钟之间');
    let scheduledAt: string | undefined;
    if (input.scheduledAt) {
      const at = Date.parse(input.scheduledAt);
      if (!Number.isFinite(at) || at <= this.now() || at > this.now() + MAX_SCHEDULE_MS) throw new ReleaseOrderError('计划时间须在 30 天以内的将来');
      scheduledAt = new Date(at).toISOString();
    }
    const targets = new Map(ids.map(targetId => [targetId, this.usableTarget(targetId, input.projectId)]));
    const version = this.resolveVersion(input.projectId, input.commitSha);
    if (!version.ok) throw new ReleaseOrderError(version.reason);
    // 已经是这一版的环境跳过；重发是明确要再执行一次，不跳。
    const current = (targetId: string) => this.state.getLatestSuccessfulReleaseRun(targetId)?.commitSha;
    const keep = (targetId: string) => input.trigger === 'retry' || current(targetId) !== input.commitSha;
    const names = waves.map((_, index) => (input.waveNames?.[index] || '').trim().slice(0, 40) || `第 ${index + 1} 波`);
    const planned = waves.map((wave, index) => ({ name: names[index], ids: wave.filter(keep) })).filter(wave => wave.ids.length > 0);
    if (planned.length === 0) throw new ReleaseOrderError('选的环境都已经是这一版，不用再发');
    return this.open({
      projectId: input.projectId, commitSha: input.commitSha, branchId: version.branchId, branchName: version.branchName,
      trigger: input.trigger, createdBy: input.operator, note, sourceOrderId: input.sourceOrderId, scheduledAt,
      idempotencyKey: input.idempotencyKey, idempotencyFingerprint: input.idempotencyKey ? fingerprint : undefined,
      waves: planned.map((wave, index) => ({ name: wave.name, observeMin: index < planned.length - 1 ? observeMin : 0,
        items: wave.ids.map(targetId => ({ targetId, targetName: targets.get(targetId)!.name, state: 'queued' as const })) })),
    });
  }

  /** 回到某个环境以前成功过的版本：走真正的回滚执行，不是把旧提交当新版本再发一次。 */
  async createRollback(input: { targetId: string; commitSha: string; note?: string; operator: string }): Promise<ReleaseOrder> {
    const target = this.state.getReleaseTarget(input.targetId);
    if (!target) throw new ReleaseOrderError('环境不存在');
    this.usableTarget(input.targetId, target.projectId);
    const live = this.state.getLatestSuccessfulReleaseRun(target.id);
    if (live?.commitSha === input.commitSha) throw new ReleaseOrderError('线上已经是这一版');
    const previous = this.state.getReleaseRuns({ targetId: target.id }).find(run => run.commitSha === input.commitSha && isSuccessfulReleaseRun(run));
    if (!previous) throw new ReleaseOrderError('这个环境没有成功发过这一版，不能回滚到它');
    return this.open({
      projectId: target.projectId, commitSha: previous.commitSha, branchId: previous.branchId, branchName: previous.artifact.branchName || previous.branchId,
      trigger: 'rollback', createdBy: input.operator, note: (input.note || '').trim().slice(0, 200) || `${target.name} 回滚`,
      waves: [{ name: '回滚', observeMin: 0, items: [{ targetId: target.id, targetName: target.name, state: 'queued', rollbackReleaseId: previous.releaseId }] }],
    });
  }

  async cancel(id: string, operator: string, alsoRunning = false): Promise<ReleaseOrder> {
    const order = this.get(id);
    if (order.adopted && !alsoRunning) throw new ReleaseOrderError('这次发布已经在执行，没有还没开始的环境');
    if (isReleaseOrderEnded(order)) return order;
    this.update(id, draft => {
      draft.cancelledAt = this.iso(); draft.cancelledBy = operator;
      for (const item of releaseOrderItems(draft)) if (item.state === 'queued' || item.state === 'awaiting-approval') item.state = 'cancelled';
      this.event(draft, `${releaseActorName(operator)} ${alsoRunning ? '停下了这张发布单，正在发的也一起停' : '取消了还没开始的部分'}`, 'warn');
    });
    // 正在启动、但执行记录已入库的也算正在发。
    if (alsoRunning) for (const item of releaseOrderItems(this.get(id))) if (item.runId && (item.state === 'running' || item.state === 'starting')) this.releases.cancelRelease(item.runId, operator);
    // 上一步还没走完时 advance 会直接返回，所以先在这里把停下的结果记进单子，不等下一拍。
    this.syncRuns(id);
    await this.advance(id);
    await this.persist(order.projectId);
    return this.get(id);
  }

  /** 审批、驳回之后立刻推进一次，不等下一拍。 */
  noteDecision(id: string, targetId: string, decision: 'approved' | 'rejected', operator: string, reason: string): void {
    this.update(id, draft => {
      const item = this.item(draft, targetId);
      if (decision === 'approved') this.event(draft, `${releaseActorName(operator)} 批准发 ${item.targetName}`, 'ok');
      else {
        item.state = 'rejected'; item.error = reason;
        this.event(draft, `${item.targetName} 被 ${releaseActorName(operator)} 驳回：${reason}`, 'bad');
      }
    });
    void this.advance(id);
  }

  resolveVersion(projectId: string, commitSha: string): ReleasableVersion {
    return buildReleaseVersionIndex(this.state, projectId, this.config).resolve(commitSha);
  }

  /* ── 内部 ── */
  private async persist(projectId: string): Promise<void> { await Promise.all([this.store.flush(), this.state.flush(projectId)]); }
  private iso(at = this.now()): string { return new Date(at).toISOString(); }

  private usableTarget(targetId: string, projectId: string): ReleaseTarget {
    const target = this.state.getReleaseTarget(targetId);
    if (!target || target.projectId !== projectId) throw new ReleaseOrderError('环境不存在或不属于这个项目');
    if (!target.isEnabled || target.lifecycle === 'archived') throw new ReleaseOrderError(`${target.name} 已停用或归档`);
    return target;
  }

  private async open(seed: Omit<ReleaseOrder, 'id' | 'number' | 'createdAt' | 'status' | 'events'>): Promise<ReleaseOrder> {
    const order: ReleaseOrder = { ...seed, id: `ord_${crypto.randomBytes(8).toString('hex')}`, number: this.store.nextNumber(seed.projectId),
      createdAt: this.iso(), status: 'running', events: [] };
    const verb: Record<ReleaseOrderTrigger, string> = { manual: '发起', promote: '发起提升', push: '推送触发', schedule: '定时规则触发', rollback: '发起回滚', retry: '发起重发' };
    this.event(order, `${releaseActorName(order.createdBy)} ${verb[order.trigger]}${order.note ? `：${order.note}` : ''}`);
    order.status = summarizeReleaseOrder(order);
    this.store.save(order);
    await this.persist(order.projectId);
    await this.requestApprovals(order.id);
    void this.advance(order.id);
    return this.get(order.id);
  }

  private update(id: string, edit: (order: ReleaseOrder) => void): ReleaseOrder {
    const order = this.get(id);
    const before = JSON.stringify(order);
    edit(order);
    order.status = summarizeReleaseOrder(order);
    if (isReleaseOrderEnded(order) && !order.finishedAt) order.finishedAt = this.iso();
    if (JSON.stringify(order) !== before) this.store.save(order);
    return order;
  }
  private item(order: ReleaseOrder, targetId: string): ReleaseOrderItem {
    const item = releaseOrderItems(order).find(row => row.targetId === targetId);
    if (!item) throw new ReleaseOrderError('这个环境不在发布单里');
    return item;
  }
  private event(order: ReleaseOrder, message: string, tone?: 'ok' | 'bad' | 'warn'): void {
    order.events.push({ at: this.iso(), text: message, ...(tone ? { tone } : {}) });
    // 第一条「谁发起」永远留着，中间过长时丢旧的。
    if (order.events.length > MAX_EVENTS) order.events.splice(1, order.events.length - MAX_EVENTS);
  }

  needsApproval(order: Pick<ReleaseOrder, 'trigger' | 'branchName'>, target: ReleaseTarget): boolean {
    return Boolean(target.governance?.required)
      || (order.trigger !== 'rollback' && target.environment === 'production' && isHotfixBranch(order.branchName));
  }

  /** 需要审批的环境一建单就提申请，审批人可以提前批；离计划时间太远的等到有效期覆盖得住再提。 */
  private requestApprovals(id: string): Promise<void> {
    // 建单和定时推进会同时走到这里，而提交申请要先核对 Git、并不快：不合并就会给同一个环境提两张申请。
    const running = this.submitting.get(id);
    if (running) return running;
    const next = this.submitApprovals(id).finally(() => { this.submitting.delete(id); });
    this.submitting.set(id, next);
    return next;
  }

  private async submitApprovals(id: string): Promise<void> {
    const order = this.get(id);
    if (order.adopted || order.cancelledAt) return;
    if (order.scheduledAt && Date.parse(order.scheduledAt) - this.now() > APPROVAL_TTL_MS / 2) return;
    for (const { targetId } of releaseOrderItems(order)) {
      const latest = this.get(id);
      const item = this.item(latest, targetId);
      const target = this.state.getReleaseTarget(targetId);
      if (!target || item.authorizationId || item.error || !['queued', 'awaiting-approval'].includes(item.state) || !this.needsApproval(latest, target)) continue;
      try {
        if (!this.governance) throw new Error('发布审批服务不可用');
        const version = item.rollbackReleaseId ? undefined : this.resolveVersion(order.projectId, order.commitSha);
        if (version && !version.ok) throw new Error(version.reason);
        if (version?.ok && version.kind === 'pinned' && !version.deploymentVersionId) throw new Error('这一版没有留存部署版本，需要审批的环境不能发它');
        const hotfix = !item.rollbackReleaseId && target.environment === 'production' && isHotfixBranch(order.branchName);
        const record = await this.governance.request({ targetId, branchId: version?.ok ? version.branchId : order.branchId, kind: 'single',
          action: item.rollbackReleaseId ? 'rollback' : 'release', rollbackReleaseId: item.rollbackReleaseId,
          deploymentVersionId: version?.ok && version.kind === 'pinned' ? version.deploymentVersionId : undefined,
          ...(hotfix ? { productionHotfix: true } : {}),
          expiresAt: this.iso(this.now() + APPROVAL_TTL_MS), reason: `发布单 #${order.number}：${order.note || '发布'}（${order.commitSha.slice(0, 7)}）`, actor: order.createdBy });
        this.update(id, draft => {
          const row = this.item(draft, targetId);
          row.authorizationId = record.id;
          this.event(draft, `${row.targetName} 需要另一位成员批准，已提交申请`);
        });
      } catch (error) {
        this.update(id, draft => {
          const row = this.item(draft, targetId);
          row.error = text(error).slice(0, MAX_ERROR);
          this.event(draft, `${row.targetName} 提交审批申请没成功：${row.error}`, 'warn');
        });
      }
    }
    await this.persist(order.projectId);
  }

  async advance(id: string): Promise<void> {
    if (this.stopped || this.advancing.has(id)) return;
    const step = this.step(id).catch(error => { console.error(`[release-order] ${id} 推进失败: ${text(error)}`); }).finally(() => { this.advancing.delete(id); });
    this.advancing.set(id, step);
    await step;
  }

  private async step(id: string): Promise<void> {
    this.syncRuns(id);
    let order = this.get(id);
    if (isReleaseOrderEnded(order) || order.adopted) return;
    if (order.scheduledAt && !order.startedAt) {
      if (Date.parse(order.scheduledAt) > this.now()) { await this.requestApprovals(id); return; }
    }
    if (!order.startedAt && !order.cancelledAt) {
      order = this.update(id, draft => { draft.startedAt = this.iso(); });
      await this.requestApprovals(id);
    }
    for (let index = 0; index < order.waves.length; index += 1) {
      order = this.get(id);
      const wave = order.waves[index];
      if (!wave.items.every(isReleaseOrderItemSettled)) { await this.runWave(id, index); order = this.get(id); }
      const current = order.waves[index];
      if (!current.items.every(isReleaseOrderItemSettled)) return;
      if (current.items.some(item => item.state === 'failed')) { this.halt(id, index, '有环境失败，后面的波次已停下'); return; }
      // 单次执行被取消或被停机打断，不能当成前一波验证通过。整单取消已有自己的收尾。
      if (!order.cancelledAt && current.items.some(item => item.state === 'cancelled')) {
        this.halt(id, index, '有环境在发布完成前中断，后面的波次已停下');
        return;
      }
      const last = index === order.waves.length - 1;
      if (last || order.cancelledAt || !current.items.some(item => item.state === 'success') || !current.observeMin) continue;
      if (!current.observeUntil) {
        this.update(id, draft => {
          draft.waves[index].observeUntil = this.iso(this.now() + current.observeMin * MINUTE);
          this.event(draft, `第 ${index + 1} 波发完，观察 ${current.observeMin} 分钟再继续`);
        });
        return;
      }
      const sick = current.items.find(item => {
        const target = this.state.getReleaseTarget(item.targetId);
        const health = target && item.state === 'success' ? readReleaseHealthSnapshot(target) : undefined;
        return health?.status === 'failed' && Date.parse(health.checkedAt) > Date.parse(item.finishedAt || '');
      });
      if (Date.parse(current.observeUntil) > this.now()) {
        if (sick) this.halt(id, index, `观察期里 ${sick.targetName} 健康检查不通过，后面的波次已停下`);
        return;
      }
      if (sick) { this.halt(id, index, `观察期里 ${sick.targetName} 健康检查不通过，后面的波次已停下`); return; }
    }
    this.update(id, () => {});
  }

  private halt(id: string, index: number, reason: string): void {
    this.update(id, draft => {
      const rest = draft.waves.slice(index + 1).flatMap(wave => wave.items).filter(item => !isReleaseOrderItemSettled(item));
      for (const item of rest) item.state = 'paused';
      draft.waves[index].observeUntil = undefined;
      if (rest.length) { draft.haltedReason = reason; this.event(draft, reason, 'bad'); }
    });
  }

  private async runWave(id: string, index: number): Promise<void> {
    const order = this.get(id);
    if (order.cancelledAt) return;
    if (!order.waves[index].startedAt) this.update(id, draft => {
      draft.waves[index].startedAt = this.iso();
      if (draft.waves.length > 1) this.event(draft, `第 ${index + 1} 波${draft.waves[index].name === `第 ${index + 1} 波` ? '' : `「${draft.waves[index].name}」`}开始`);
    });
    const ready: string[] = [];
    for (const row of order.waves[index].items) {
      if (row.state !== 'queued' && row.state !== 'awaiting-approval') continue;
      const target = this.state.getReleaseTarget(row.targetId);
      if (!target) { this.settle(id, row.targetId, 'failed', '环境已不存在'); continue; }
      if (this.needsApproval(order, target)) {
        const record = this.authorizationOf(row);
        if (!record) { this.settle(id, row.targetId, 'failed', row.error || '没有审批申请，请重新发起'); continue; }
        if (record.status === 'rejected' || record.status === 'revoked') {
          this.settle(id, row.targetId, 'rejected', record.decisionReason || (record.status === 'revoked' ? '申请已撤销' : '申请被驳回')); continue;
        }
        if (Date.parse(record.expiresAt) <= this.now()) { this.settle(id, row.targetId, 'rejected', '审批申请过期了还没人处理，请重新发起'); continue; }
        if (record.status === 'pending') {
          if (row.state !== 'awaiting-approval') this.update(id, draft => {
            const item = this.item(draft, row.targetId); item.state = 'awaiting-approval';
            this.event(draft, `${item.targetName} 在等审批`, 'warn');
          });
          continue;
        }
      }
      // 环境正被别的发布占用、CDS 正在更新自己：都排队等，不算失败。
      if (this.releases.isTargetBusy(row.targetId).busy || selfUpdateDrainBlockReason(this.now())) {
        if (row.state !== 'queued') this.update(id, draft => { this.item(draft, row.targetId).state = 'queued'; });
        continue;
      }
      ready.push(row.targetId);
    }
    if (ready.length === 0) return;
    // 先落「正在启动」再派发：万一途中进程没了，重启后能认出来，不会悄悄再发一次。
    this.update(id, draft => { for (const targetId of ready) { const item = this.item(draft, targetId); item.state = 'starting'; item.startedAt = this.iso(); item.error = undefined; } });
    try { await this.persist(order.projectId); }
    catch (error) {
      // 没落稳就不派发：退回排队，下一拍再试。
      this.update(id, draft => { for (const targetId of ready) { const item = this.item(draft, targetId); item.state = draft.cancelledAt ? 'cancelled' : 'queued'; item.startedAt = undefined; } });
      throw error;
    }
    await Promise.all(ready.map(targetId => this.dispatch(id, targetId)));
    await this.persist(order.projectId);
  }

  private async dispatch(id: string, targetId: string): Promise<void> {
    const order = this.get(id);
    const item = this.item(order, targetId);
    const assertDispatchAllowed = () => {
      const drain = selfUpdateDrainBlockReason(this.now());
      if (drain) throw new Error(drain);
      if (this.stopped) throw new Error('CDS 正在停止，还没有开始');
      // 执行记录一旦挂到单子上，就由 cancel(alsoRunning) 决定是否停它。
      // 落盘后重验准入时，不能把「只取消排队」扩大成停止已登记的执行。
      const current = this.get(id);
      if (current.cancelledAt && !this.item(current, targetId).runId) throw new Error('发布单已停下，没有开始');
    };
    try {
      let run: ReleaseRun;
      if (item.rollbackReleaseId) {
        const latest = this.state.getReleaseRuns({ targetId })[0];
        if (!latest) throw new Error('这个环境没有可回滚的发布记录');
        assertDispatchAllowed();
        run = await this.releases.startRollback(latest.releaseId, order.createdBy, item.rollbackReleaseId, undefined, item.authorizationId, id, assertDispatchAllowed);
      } else {
        const version = this.resolveVersion(order.projectId, order.commitSha);
        if (!version.ok) throw new Error(version.reason);
        run = await this.releases.startRelease({ branchId: version.branchId, targetId, operator: order.createdBy, expectedCommitSha: order.commitSha,
          previewUrl: version.kind === 'tip' ? version.previewUrl : '', ...(version.kind === 'pinned' ? { batchSource: version.source } : {}),
          authorizationId: item.authorizationId, orderId: id, assertDispatchAllowed });
      }
      this.update(id, draft => { const row = this.item(draft, targetId); row.runId = run.releaseId; row.startedAt = run.startedAt; if (row.state === 'starting') row.state = 'running'; });
    } catch (error) {
      // 执行一入库就记下了是哪一次；没记下就是根本没开始。
      const run = this.state.getReleaseRun(this.item(this.get(id), targetId).runId || '');
      if (run && !isReleaseRunTerminal(run.status)) { this.update(id, draft => { this.item(draft, targetId).state = 'running'; }); return; }
      if (!run && this.stopped && !this.get(id).cancelledAt) {
        // 停机时还没真正开始：退回排队，重启后接着发，不算失败。
        this.update(id, draft => { const row = this.item(draft, targetId); row.state = 'queued'; row.startedAt = undefined; });
        return;
      }
      const cancelled = run ? run.failure?.code === 'release.cancelled' : !!this.get(id).cancelledAt;
      this.settle(id, targetId, cancelled ? 'cancelled' : 'failed', run?.errorMessage || text(error));
    }
  }

  private settle(id: string, targetId: string, state: 'success' | 'failed' | 'cancelled' | 'rejected', error?: string, at?: string): void {
    this.update(id, draft => {
      const item = this.item(draft, targetId);
      if (isReleaseOrderItemSettled(item)) return;
      item.state = state; item.finishedAt = at || this.iso(); item.error = state === 'success' ? undefined : error?.slice(0, MAX_ERROR);
      const said = { success: '发布成功，入口检查通过', failed: `发布失败${error ? `：${error.slice(0, 160)}` : ''}`, cancelled: '没有开始，已取消', rejected: `不发了：${error || '审批没通过'}` }[state];
      this.event(draft, `${item.targetName} ${said}`, state === 'success' ? 'ok' : state === 'cancelled' ? 'warn' : 'bad');
    });
  }

  /** 执行结果只认 ReleaseRun；占用没释放完（收尾中）先不往下走。 */
  private syncRuns(id: string): void {
    for (const item of releaseOrderItems(this.get(id))) {
      if ((item.state !== 'running' && item.state !== 'starting') || !item.runId) continue;
      const run = this.state.getReleaseRun(item.runId);
      if (!run) { this.settle(id, item.targetId, 'failed', '执行记录已不存在，请核对线上实际版本'); continue; }
      if (!isReleaseRunTerminal(run.status) || this.releases.isTargetBusy(item.targetId).busy) continue;
      if (isSuccessfulReleaseRun(run)) this.settle(id, item.targetId, 'success', undefined, run.finishedAt);
      else this.settle(id, item.targetId, run.failure?.code === 'release.cancelled' ? 'cancelled' : 'failed', run.errorMessage, run.finishedAt);
    }
  }

  private recoverInterruptedDispatch(): void {
    for (const order of this.store.list()) for (const item of releaseOrderItems(order)) {
      if (item.state !== 'starting') continue;
      // 执行记录先入库、发布单后落盘，中间断掉就靠「同一环境、同一版、在启动之后、还没有归属」认回来。
      const run = this.state.getReleaseRun(item.runId || '') || this.state.getReleaseRuns({ targetId: item.targetId })
        .find(candidate => candidate.commitSha === order.commitSha && candidate.startedAt >= (item.startedAt || order.createdAt) && !this.store.orderIdOfRun(candidate.releaseId));
      if (run) this.update(order.id, draft => { const row = this.item(draft, item.targetId); row.runId = run.releaseId; row.state = 'running'; });
      else this.settle(order.id, item.targetId, 'failed', '启动途中 CDS 重启，没有执行。请核对后重发');
    }
  }

  private linkRun(id: string, run: ReleaseRun): void {
    this.update(id, draft => { const row = this.item(draft, run.targetId); row.runId = run.releaseId; row.startedAt = run.startedAt; });
  }

  /** 旧发布页、自动规则和批次发起的执行也补一张单，追溯时每次发布都查得到来处。 */
  private adopt(run: ReleaseRun): void {
    if (this.store.orderIdOfRun(run.releaseId)) return;
    const target = this.state.getReleaseTarget(run.targetId);
    const item: ReleaseOrderItem = { targetId: run.targetId, targetName: target?.name || run.targetId, state: 'running', runId: run.releaseId, startedAt: run.startedAt };
    const batch = run.batchId ? this.store.list(run.projectId).find(order => order.batchId === run.batchId) : undefined;
    if (batch && !releaseOrderItems(batch).some(row => row.targetId === run.targetId)) {
      this.update(batch.id, draft => { draft.finishedAt = undefined; draft.waves[0].items.push(item); });
    } else {
      const jobId = /^system:scheduled-job:(.+)$/.exec(run.operator || '')?.[1];
      const job = jobId ? this.state.getScheduledJob(jobId) : undefined;
      const trigger: ReleaseOrderTrigger = run.rollbackOf ? 'rollback' : job ? (job.schedule.type === 'push' ? 'push' : 'schedule') : 'manual';
      const order: ReleaseOrder = { id: `ord_${crypto.randomBytes(8).toString('hex')}`, number: this.store.nextNumber(run.projectId), projectId: run.projectId,
        commitSha: run.commitSha, branchId: run.branchId, branchName: run.artifact.branchName || run.branchId, trigger, createdBy: run.operator || 'unknown',
        createdAt: run.startedAt, startedAt: run.startedAt, note: job?.name || (run.batchId ? '批次发布' : run.forceReason ? `强制发布：${run.forceReason}` : ''),
        ruleId: job?.id, batchId: run.batchId, adopted: true, status: 'running', events: [],
        waves: [{ name: run.batchId ? '批次' : target?.name || '发布', observeMin: 0, startedAt: run.startedAt, items: [item] }] };
      this.event(order, `${releaseActorName(order.createdBy)} ${trigger === 'rollback' ? '发起回滚' : trigger === 'push' ? '推送触发' : trigger === 'schedule' ? '定时规则触发' : '发起'}${order.note ? `：${order.note}` : ''}`);
      this.store.save(order);
    }
  }
}
