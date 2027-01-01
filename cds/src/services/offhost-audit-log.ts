import { createHash } from 'node:crypto';
import { compactServerEventValue, createServerEventId, enrichServerEventRecord } from './server-event-log-store.js';
import type { ServerEventLogSink, ServerEventRecord } from './server-event-log-store.js';
import { r2BackupConfigFromEnv, uploadAndVerifyR2Object } from './infra-backup-r2.js';
import type { R2BackupConfig } from './infra-backup-r2.js';

type EventInput = Omit<ServerEventRecord, '_id' | 'ts'> & { ts?: Date | string };

type CopyProgress = {
  stage: '读取待传记录' | '准备副本' | 'PUT' | 'HEAD' | '长度和摘要核验' | '写入本地回执' | '等待熔断恢复';
  status?: number;
  initialPutStatus?: number;
  requestId?: string | null;
};

function copyFailure(progress: CopyProgress, error: unknown, label = '预览登录审计副本'): string {
  // Neither R2 error XML nor Mongo errors are safe to include verbatim.
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : '';
  const reason = progress.status ? 'HTTP ' + progress.status
    : progress.stage === '长度和摘要核验' ? '远端长度或摘要不匹配'
    : name === 'TimeoutError' || name === 'AbortError' ? name
    : typeof code === 'number' && Number.isInteger(code) ? '错误码 ' + code
    : /^Mongo(?:Server|Network|NetworkTimeout|OperationTimeout|ServerSelection|WriteConcern)Error$/.test(name) ? name
    : '未完成';
  return label + ' ' + progress.stage + ' ' + reason;
}

export interface OffHostAuditLogOptions {
  primary?: ServerEventLogSink | null;
  config: R2BackupConfig;
  prefix: string;
  fetchImpl?: typeof fetch;
  /** 测试注入时钟 */
  now?: () => number;
  /** 连续失败多少次后打开熔断（默认 5） */
  breakerOpenAfter?: number;
  /** 熔断打开后隔多久再试一条（默认 5 分钟） */
  breakerRetryMs?: number;
  /** 失败事件最短间隔（默认 60 秒）：每次失败都写一条错误事件会把事件表刷爆 */
  failureEventMinIntervalMs?: number;
}

export interface OffHostAuditBreakerState {
  consecutiveFailures: number;
  open: boolean;
  openedAt: string | null;
  nextRetryAt: string | null;
  /** 熔断期间没有尝试上传、直接跳过的事件数（本地主存储照常写入） */
  skippedWhileOpen: number;
  lastError: string | null;
}

const DEFAULT_BREAKER_OPEN_AFTER = 5;
const DEFAULT_BREAKER_RETRY_MS = 5 * 60 * 1000;
const DEFAULT_FAILURE_EVENT_MIN_INTERVAL_MS = 60 * 1000;

export function offHostAuditConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): { config: R2BackupConfig; prefix: string } | null {
  const config = r2BackupConfigFromEnv(env);
  if (!config) return null;
  const prefix = String(env.R2_AUDIT_PREFIX || `${config.prefix}/audit-log`)
    .trim().replace(/^\/+|\/+$/g, '');
  return prefix ? { config, prefix } : null;
}

export class OffHostAuditLogSink implements ServerEventLogSink {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private failures = 0;
  private lastError = '';
  /**
   * 熔断（2026-09-08 宿主过载复盘）：线上曾连续失败 54256 次——每条服务器事件都
   * 触发一次注定失败的上传 + 校验，再各写一条错误事件（每秒约 2 条），把事件表
   * 刷到只剩它自己。打开后只让 primary 落本地，每 breakerRetryMs 放一条探路；
   * 探路成功即关闭并补一条恢复事件（带跳过数），失败事件按最短间隔限频。
   */
  private breakerOpenedAt: number | null = null;
  private nextRetryAt = 0;
  private skippedWhileOpen = 0;
  private lastFailureEventAt = 0;
  private nextAuditCheck = 0;
  /** 半开探路只放一条：到点后排在队里的其余事件仍然跳过，探路成功才整体放行。 */
  private halfOpenProbeInFlight = false;

  private readonly previewStore: ServerEventLogSink['previewCopies'];
  private previewRecovering = false;
  private previewError: string | null = null;
  private staging = 0;
  private previewWork?: Promise<void>;
  private previewRetry?: NodeJS.Timeout;
  private readonly previewQueue: ServerEventRecord[] = [];

  constructor(private readonly opts: OffHostAuditLogOptions) {
    this.previewStore = opts.primary?.previewCopies;
    if (this.previewStore) this.drainPreviewCopies(true);
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  breakerState(): OffHostAuditBreakerState {
    return {
      consecutiveFailures: this.failures,
      open: this.breakerOpenedAt !== null,
      openedAt: this.breakerOpenedAt === null ? null : new Date(this.breakerOpenedAt).toISOString(),
      nextRetryAt: this.breakerOpenedAt === null ? null : new Date(this.nextRetryAt).toISOString(),
      skippedWhileOpen: this.skippedWhileOpen,
      lastError: this.failures > 0 ? this.lastError : null,
    };
  }

  /** 熔断打开且还没到探路时刻 → 本条不上传。 */
  private shouldSkipUpload(): boolean {
    if (this.breakerOpenedAt === null) return false;
    return this.now() < this.nextRetryAt;
  }

  private onUploadSuccess(): void {
    const wasOpen = this.breakerOpenedAt !== null;
    const skipped = this.skippedWhileOpen;
    this.failures = 0;
    this.breakerOpenedAt = null;
    this.nextRetryAt = 0;
    this.skippedWhileOpen = 0;
    if (wasOpen) {
      this.opts.primary?.record({
        category: 'system', severity: 'info', source: 'offhost-audit',
        action: 'offhost.audit.write.recovered',
        message: `不可变审计日志外发已恢复（熔断期间跳过 ${skipped} 条，仅本地留存）`,
        details: { skippedWhileOpen: skipped },
      });
    }
  }

  private onUploadFailure(err: unknown, progress?: CopyProgress, originalEventId?: string): void {
    this.failures += 1;
    this.lastError = (err as Error).message;
    const now = this.now();
    const openAfter = this.opts.breakerOpenAfter ?? DEFAULT_BREAKER_OPEN_AFTER;
    const retryMs = this.opts.breakerRetryMs ?? DEFAULT_BREAKER_RETRY_MS;
    const justOpened = this.breakerOpenedAt === null && this.failures >= openAfter;
    if (justOpened) this.breakerOpenedAt = now;
    if (this.breakerOpenedAt !== null) this.nextRetryAt = now + retryMs;
    const minInterval = this.opts.failureEventMinIntervalMs ?? DEFAULT_FAILURE_EVENT_MIN_INTERVAL_MS;
    // 限频：熔断刚打开那条必发（运维要知道从此只剩本地），其余按最短间隔。
    if (!justOpened && now - this.lastFailureEventAt < minInterval) return;
    this.lastFailureEventAt = now;
    const open = this.breakerOpenedAt !== null;
    this.opts.primary?.record({
      category: 'system', severity: 'error', source: 'offhost-audit',
      action: 'offhost.audit.write.failed',
      message: open
        ? `不可变审计日志外发失败（连续第 ${this.failures} 次），熔断已打开：${Math.round(retryMs / 60000)} 分钟后再探路，期间事件只留本地（已跳过 ${this.skippedWhileOpen} 条）`
        : `不可变审计日志外发失败（连续第 ${this.failures} 次）`,
      error: { message: this.lastError },
      details: {
        ...(originalEventId ? { originalEventId } : {}),
        ...(progress ? { stage: progress.stage, httpStatus: progress.status, auditRequestId: progress.requestId } : {}),
        ...(progress?.initialPutStatus ? { initialPutStatus: progress.initialPutStatus } : {}),
        consecutiveFailures: this.failures,
        breakerOpen: open,
        nextRetryAt: open ? new Date(this.nextRetryAt).toISOString() : null,
        skippedWhileOpen: this.skippedWhileOpen,
      },
    });
  }

  /**
   * `record` 是**发出去就不管**的（返回 void，调用方无从等待、无从捕获）。
   * 所以这里绝不能把失败重新抛出去：抛进这条没人接的链，就是一个「无人处理的
   * 拒绝」，而 Node 默认把它当致命错误终止进程。
   *
   * 2026-08-18 就是这么炸的：本机 R2 凭据回 401 → 每条事件上传都失败 → 启动后
   * 第一条事件就把 cds-master 打死 → systemd 反复重启超限 → 全站 18 分钟不可用。
   * 一条审计日志传不出去，代价不该是整台 CDS。
   *
   * 现在改成：记一条失败事件 + 累计连续失败次数，然后**咽下**。传不出去这件事
   * 由 {@link consecutiveFailures} 暴露出来，让健康探针去判断严重程度——
   * 咽下不等于藏起来。
   */
  record(record: EventInput): void {
    const primary = this.opts.primary;
    let originalEventId: string | undefined;
    if (primary?.queueRecord) originalEventId = primary.queueRecord(record);
    else primary?.record(record);
    if (this.shouldSkipUpload()) {
      this.skippedWhileOpen += 1;
      return;
    }
    this.pending += 1;
    this.chain = this.chain.then(async () => {
      try {
        // 队列里的事件是在熔断打开**之前**入队的，真正轮到它上传时熔断可能已经开了
        // （事件来得比失败快）：执行时再判一次，否则积压的几千条还是会逐条撞 R2
        // （Codex PR #1516 P1）。到探路时刻也只放一条半开探路，其余照常跳过。
        if (!this.claimUploadSlot()) {
          this.skippedWhileOpen += 1;
          return;
        }
        const progress: CopyProgress = { stage: '准备副本' };
        try {
          const recovery = await this.upload(record, { progress, claimCheck: () => this.claimAuditCheck() });
          this.onUploadSuccess();
          if (recovery) primary?.record({
            category: 'system', severity: 'info', source: 'offhost-audit',
            action: 'offhost.audit.write.reconciled', message: '审计副本上传异常后已核对长度和摘要',
            details: { ...recovery, ...(originalEventId ? { originalEventId } : {}) },
          });
        } catch (err) {
          this.onUploadFailure(new Error(copyFailure(progress, err, '审计副本')), progress, originalEventId);
        } finally {
          this.halfOpenProbeInFlight = false;
        }
      } finally {
        this.pending -= 1;
      }
    });
  }

  // 每分钟最多核对一次结果不确定的普通异步 PUT。连续故障及半开探路均不追加请求。
  private claimAuditCheck(): boolean {
    const now = this.now();
    if (this.failures || this.halfOpenProbeInFlight || now < this.nextAuditCheck) return false;
    this.nextAuditCheck = now + 60_000;
    return true;
  }

  /** 熔断关着 → 可上传；开着且到点且没有别的探路在飞 → 认领这一条半开探路；否则跳过。 */
  private claimUploadSlot(): boolean {
    if (this.breakerOpenedAt === null) return true;
    if (this.now() < this.nextRetryAt) return false;
    if (this.halfOpenProbeInFlight) return false;
    this.halfOpenProbeInFlight = true;
    return true;
  }

  /** 连续失败次数（成功一次即归零）。健康探针据此判断「离机审计是不是已经哑了」。 */
  consecutiveFailures(): number {
    return this.failures;
  }

  /** 最近一次失败原因，没失败过就是 null。 */
  lastFailure(): string | null {
    return this.previewError ?? (this.failures > 0 ? this.lastError : null);
  }

  async recordImmediate(record: EventInput): Promise<void> {
    // Only a successful, read-only preview probe can return after the
    // journalled local write. The caller still reads it back synchronously.
    // Keep errors, grants, mutations and all other audits on the original path.
    if (record.source === 'preview-login' && record.action === 'preview.binding.response'
      && record.details?.policy === 'preview-login' && record.details.localDecision === 'success'
      && record.details.challengeVerified === true && record.details.httpStatus === 200
      && this.previewStore && !this.previewRecovering && !this.previewRetry && !this.failures
      && this.previewQueue.length + this.staging < 16) {
      this.staging++;
      try {
        const doc = await this.previewStore.stage(record);
        this.previewQueue.push(doc);
        this.drainPreviewCopies(false);
      } catch (error) {
        // A write timeout may still leave a pending document. Recover the
        // copy by ID later without retrying a one-time identity operation.
        this.schedulePreviewRecovery();
        throw error;
      } finally {
        this.staging--;
      }
      return;
    }
    // 熔断期间同样只落本地：recordImmediate 的调用方在等这个 promise，
    // 让它去撞一次注定失败的上传只会把请求拖慢。
    if (!this.claimUploadSlot()) {
      this.skippedWhileOpen += 1;
      await this.opts.primary?.recordImmediate?.(record);
      return;
    }
    await Promise.all([
      this.opts.primary?.recordImmediate?.(record),
      this.upload(record).then(
        () => { this.halfOpenProbeInFlight = false; this.onUploadSuccess(); },
        (err) => { this.halfOpenProbeInFlight = false; this.onUploadFailure(err); throw err; },
      ),
    ]);
  }

  async flush(): Promise<void> {
    await this.chain.catch(() => undefined);
    await this.previewWork;
    await this.opts.primary?.flush?.();
  }

  // One bounded worker, no idle polling. After a crash or failed verification,
  // reload only unconfirmed events. Never replay the SSO ticket or project call.
  private drainPreviewCopies(recover: boolean): void {
    const copies = this.previewStore;
    if (!copies || this.previewWork || this.previewRetry) return;
    this.previewRecovering = recover;
    let progress: CopyProgress = { stage: '读取待传记录' };
    this.previewWork = (async () => {
      for (;;) {
        if (recover) {
          progress = { stage: '读取待传记录' };
          const batch = await copies.pending();
          recover = batch.length === 16;
          const queued = new Set(this.previewQueue.map(row => row._id));
          this.previewQueue.push(...batch.filter(row => !queued.has(row._id)));
        }
        while (this.previewQueue.length) {
          if (!this.claimUploadSlot()) {
            progress = { stage: '等待熔断恢复' };
            throw new Error('预览登录审计等待离机存储恢复');
          }
          const row = this.previewQueue.shift()!;
          progress = { stage: '准备副本', requestId: row.requestId };
          try {
            await this.upload(row, { stagedId: row._id, progress });
            this.onUploadSuccess();
            progress.stage = '写入本地回执';
            await copies.confirm(row._id);
          } finally {
            this.halfOpenProbeInFlight = false;
          }
        }
        if (!recover) {
          this.previewError = null;
          return;
        }
      }
    })().catch(error => {
      // Leave the durable marker intact. Do not expose any upstream payload.
      this.previewQueue.length = 0;
      if (progress.stage !== '等待熔断恢复') {
        this.previewError = copyFailure(progress, error);
        if (progress.stage === 'PUT' || progress.stage === 'HEAD' || progress.stage === '长度和摘要核验') {
          this.onUploadFailure(new Error(this.previewError), progress);
        } else {
          // A local storage error must never trip the shared R2 breaker.
          this.opts.primary?.record({ category: 'system', severity: 'error', source: 'offhost-audit',
            action: 'preview.copy.local.failed', error: { message: this.previewError },
            details: { stage: progress.stage, auditRequestId: progress.requestId } });
        }
      }
      this.schedulePreviewRecovery();
    }).finally(() => {
      this.previewWork = undefined;
      this.previewRecovering = false;
      if (this.previewQueue.length) this.drainPreviewCopies(false);
    });
  }

  private schedulePreviewRecovery(): void {
    if (this.previewRetry) return;
    this.previewRetry = setTimeout(() => {
      this.previewRetry = undefined;
      if (this.previewWork) this.schedulePreviewRecovery();
      else this.drainPreviewCopies(true);
    }, Math.max(30_000, this.nextRetryAt - this.now()));
    this.previewRetry.unref();
  }

  findRecent(filter?: Parameters<NonNullable<ServerEventLogSink['findRecent']>>[0]): ReturnType<NonNullable<ServerEventLogSink['findRecent']>> {
    return this.opts.primary?.findRecent?.(filter) ?? Promise.resolve([]);
  }

  get pendingCount(): number {
    return this.pending;
  }

  private async upload(record: EventInput, { stagedId, progress, claimCheck }: {
    stagedId?: string; progress?: CopyProgress; claimCheck?: () => boolean;
  } = {}) {
    // A recovered copy must never inherit another request's identity or use
    // its historical event time to sign a new storage request.
    const ts = record.ts ? new Date(record.ts) : new Date();
    const safeTs = Number.isFinite(ts.getTime()) ? ts : new Date();
    const id = stagedId ? createHash('sha256').update(stagedId).digest('hex') : createServerEventId();
    const enriched = stagedId ? { _id: id, ...record, details: { ...record.details } } : enrichServerEventRecord(record);
    if (stagedId && enriched.details) delete enriched.details.copyPending;
    const doc = compactServerEventValue({
      ...enriched,
      _id: id,
      ts: safeTs.toISOString(),
    }) as Record<string, unknown>;
    const day = safeTs.toISOString().slice(0, 10).replaceAll('-', '/');
    const objectKey = `${this.opts.prefix}/${day}/${safeTs.getTime()}-${id}.json`;
    const result = await uploadAndVerifyR2Object({
      purpose: 'audit',
      claimAuditCheck: claimCheck,
      config: this.opts.config,
      objectKey,
      // BSON normalizes undefined to null. Use the same bytes after a restart.
      body: Buffer.from(`${stagedId ? JSON.stringify(doc, (_key, value) => value ?? null) : JSON.stringify(doc)}\n`, 'utf8'),
      contentType: 'application/json',
      now: stagedId ? new Date() : safeTs,
      fetchImpl: progress ? async (input, init) => {
        progress.stage = init?.method === 'HEAD' ? 'HEAD' : 'PUT';
        progress.status = undefined;
        const response = await (this.opts.fetchImpl ?? fetch)(input,
          { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(15_000) });
        if (claimCheck && progress.stage === 'PUT' && !response.ok) progress.initialPutStatus ??= response.status;
        if (!response.ok) progress.status = response.status;
        else if (progress.stage === 'HEAD') progress.stage = '长度和摘要核验';
        return response;
      } : this.opts.fetchImpl,
    });
    return result.recovery;
  }
}
