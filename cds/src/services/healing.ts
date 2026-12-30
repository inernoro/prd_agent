import { randomUUID } from 'node:crypto';
import type { HealingLive, HealingOverview, HealingTask } from '../shared/healing.js';
import { projectDay, withPast, type DaySnapshot } from './healing-day.js';
import { localDiagnosticAgent, type DiagnosticAgent } from './healing-agent.js';
import type { HealingInvestigations } from './healing-investigations.js';
import { HealingQueue, HealingReceiptExpired, HEARTBEAT_MS, fingerprint, type HealingBatch, type HealingSignal } from './healing-queue.js';
import { HealingCapacityError, type HealingQuery, type HealingStore } from './healing-store.js';

const MAX_PENDING = 4096;
type Batch = HealingBatch & { key: string; successAt?: number; appended?: boolean };

export interface HealingOptions {
  investigations?: Map<string, HealingInvestigations> | (() => Map<string, HealingInvestigations> | undefined);
  now?: () => number;
  agent?: DiagnosticAgent;
  related?: (task: HealingTask, now: number, day?: DaySnapshot) => HealingTask['related'];
  /** Pause consumption independently of evidence collection. */
  paused?: boolean;
}

/** Bounded fire-and-forget ingress. No database call runs on a request's critical path. */
export class HealingService {
  private readonly queue: HealingQueue;
  private readonly agent: DiagnosticAgent;
  private readonly pending = new Map<string, Batch>();
  private pendingCount = 0;
  private dropped = 0;
  private unconfirmed = 0;
  private lastDegradedAt?: number;
  private retry?: Batch;
  private failures = 0;
  private workerError = false;
  private flushing?: Promise<void>;
  private flushTimer?: NodeJS.Timeout;
  private workerTimer?: NodeJS.Timeout;
  private working?: Promise<number>;
  private snapshot?: { expiresAt: number; read: Promise<HealingLive> };
  private readonly extras = new WeakMap<HealingLive, ReturnType<typeof projectDay>['extras']>();
  private day?: DaySnapshot;
  private dayTimer?: NodeJS.Timeout;
  private firstDay?: Promise<void>;
  private dayFailed = false;
  private investigations?: Map<string, HealingInvestigations>;
  private scanTimer?: NodeJS.Timeout;
  private scanning?: Promise<void>;
  private scanFailed = false;
  private active?: AbortController;
  private closed = false;
  private started = false;

  constructor(private readonly store: HealingStore, private readonly options: HealingOptions = {}) {
    this.queue = new HealingQueue(store, options.now);
    this.agent = options.agent ?? localDiagnosticAgent;
  }

  capture(signal: HealingSignal): string | undefined {
    if (this.closed) return;
    if (this.full()) return;
    const key = fingerprint(signal);
    this.batch(key).events.push(signal);
    this.pendingCount++;
    this.scheduleFlush();
    return key;
  }

  success(key: string, at: number) {
    if (this.closed) return;
    if (this.full()) return;
    const batch = this.batch(key);
    if (!batch.successAt) this.pendingCount++;
    batch.successAt = at;
    this.scheduleFlush();
  }

  private markDegraded() {
    this.lastDegradedAt = (this.options.now ?? Date.now)();
  }

  private full() {
    if (this.pendingCount < MAX_PENDING) return false;
    this.dropped++;
    this.markDegraded();
    return true;
  }

  private batch(key: string) {
    let batch = this.pending.get(key);
    if (!batch) {
      batch = { key, id: randomUUID(), events: [] };
      this.pending.set(key, batch);
    }
    return batch;
  }

  private scheduleFlush() {
    if (this.closed || this.flushTimer || this.flushing) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => { /* pending batch kept for the next bounded retry */ });
    }, this.failures ? Math.min(30_000, 500 * 2 ** Math.min(this.failures, 6)) : 100);
    this.flushTimer.unref();
  }

  flush() {
    if (!this.flushing) {
      this.flushing = this.drain().finally(() => {
        this.flushing = undefined;
        if (this.pendingCount) this.scheduleFlush();
      });
    }
    return this.flushing;
  }

  private async drain() {
    while (this.retry || this.pending.size) {
      const batch = this.retry ?? this.pending.values().next().value!;
      if (!this.retry) this.pending.delete(batch.key);
      const count = batch.events.length + Number(batch.successAt !== undefined);
      try {
        if (!batch.appended) {
          await this.queue.append(batch);
          batch.appended = true;
        }
        if (batch.successAt !== undefined) await this.queue.success(batch.key, batch.successAt);
      } catch (error) {
        this.markDegraded();
        if (error instanceof HealingReceiptExpired) {
          this.unconfirmed += batch.events.length;
          if (batch.successAt !== undefined) this.dropped++;
        } else if (error instanceof HealingCapacityError) {
          // Retrying a permanent rejection would starve unrelated fingerprints.
          this.dropped += batch.appended ? 1 : count;
        } else {
          // Preserve the same id if the acknowledgement, rather than the write, was lost.
          this.retry = batch;
          this.failures++;
          throw error;
        }
      }
      this.retry = undefined;
      this.failures = 0;
      this.pendingCount -= count;
    }
  }

  async list(query: HealingQuery): Promise<HealingOverview> {
    const result = await this.store.list(query);
    return { ...result, collector: this.collector() };
  }

  private collector() {
    return { pending: this.pendingCount, dropped: this.dropped,
      degraded: this.failures > 0 || this.workerError || this.dayFailed || this.scanFailed, paused: Boolean(this.options.paused) };
  }

  /** Independent of the issue database, including while all reads and writes fail. */
  health() {
    return { ...this.collector(), lastDegradedAt: this.lastDegradedAt, unconfirmed: this.unconfirmed };
  }

  /** Share one bounded read across open dashboards. Never reuse a failed or stale snapshot. */
  live(): Promise<HealingLive> {
    const now = this.options.now ?? Date.now;
    if (this.snapshot && now() < this.snapshot.expiresAt) return this.snapshot.read;
    const read = Promise.all([this.store.recent(), this.firstDay]).then(([rows]) => {
      const asOf = now();
      const { issues, extras, truncated } = projectDay(rows, this.day, asOf);
      const data: HealingLive = { asOf, issues, truncated, collector: this.collector(), coverage: this.day?.coverage };
      this.extras.set(data, extras);
      if (this.snapshot?.read === read) this.snapshot.expiresAt = asOf + 1_000;
      return data;
    });
    this.snapshot = { expiresAt: Infinity, read };
    void read.catch(() => { if (this.snapshot?.read === read) this.snapshot = undefined; });
    return read;
  }

  async detail(id: string, includeDay = false) {
    const issue = await this.issue(id, includeDay);
    const desk = issue?.projectId && this.investigations?.get(issue.projectId);
    if (!issue || !desk) return issue;
    try {
      const investigation = await desk.status(issue);
      if (investigation) return { ...issue, investigation };
    } catch {
      this.scanFailed = true;
      this.markDegraded();
    }
    return issue;
  }

  private async issue(id: string, includeDay: boolean) {
    const stored = await this.queue.detail(id);
    if (!includeDay || !this.firstDay) return stored;
    const data = await this.live();
    const row = data.issues.find(item => item.id === id);
    const extra = this.extras.get(data)?.get(id);
    if (!row || !extra || (stored?.count ?? 0) !== row.count - (row.pastCount ?? 0)) return stored;
    return withPast(row, stored, extra);
  }

  // Independent of dashboard reads. Shares the bounded day projection and never runs a command.
  private async scan() {
    try {
      const snapshot = await this.live();
      if (this.closed) return;
      if (snapshot.coverage?.stale) throw new Error('stale_healing_snapshot');
      const results = await Promise.allSettled([...this.investigations!.values()].map(
        desk => desk.observe(snapshot.issues, snapshot.asOf)));
      this.scanFailed = results.some(result => result.status === 'rejected');
    } catch { this.scanFailed = true; }
    if (this.scanFailed) this.markDegraded();
    if (!this.closed) this.scanTimer = setTimeout(() => { this.scanning = this.scan(); }, 300_000).unref();
  }

  start(readDay?: (at: number) => Promise<DaySnapshot>) {
    if (this.started || this.closed) return;
    this.started = true;
    if (readDay) {
      // One refresh for all users, including when no dashboard is open. The
      // existing collector self-check also alarms on a failed history read.
      const refresh = async () => {
        const now = this.options.now ?? Date.now;
        let timer: NodeJS.Timeout | undefined;
        try {
          this.day = await Promise.race([readDay(now()), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('healing_day_timeout')), 1_800).unref();
          })]);
          this.dayFailed = this.day.coverage.incidents === 'failed';
        } catch {
          this.dayFailed = true;
          if (this.day) this.day.coverage = { ...this.day.coverage, stale: true };
        } finally {
          clearTimeout(timer);
          if (this.dayFailed) this.markDegraded();
          if (!this.closed) this.dayTimer = setTimeout(refresh, 30_000).unref();
        }
      };
      this.firstDay = refresh();
    }
    if (this.options.paused) return;
    try {
      const configured = this.options.investigations;
      this.investigations = typeof configured === 'function' ? configured() : configured;
      if (this.investigations?.size) this.scanning = this.scan();
    } catch {
      this.scanFailed = true;
      this.markDegraded();
    }
    const tick = async () => {
      let delay = 5000;
      try {
        const processed = await this.runAvailable();
        this.workerError = false;
        if (processed === 30) delay = 250;
      } catch {
        this.workerError = true;
        this.markDegraded();
        delay = 15_000;
      }
      if (!this.closed) this.workerTimer = setTimeout(tick, delay).unref();
    };
    this.workerTimer = setTimeout(tick, 1000).unref();
  }

  runAvailable() {
    if (!this.working) this.working = this.consume().finally(() => { this.working = undefined; });
    return this.working;
  }

  private async consume() {
    let count = 0;
    while (!this.closed && !this.options.paused && count < 30) {
      const lease = await this.queue.claim(this.agent.name);
      if (!lease || this.closed) break;
      count++;
      const controller = this.active = new AbortController();
      const heartbeat = setInterval(() => {
        void this.queue.heartbeat(lease).then(ok => { if (!ok) controller.abort(); }, () => controller.abort());
      }, HEARTBEAT_MS).unref();
      const timeout = setTimeout(() => controller.abort(), 10 * 60_000).unref();
      try {
        const related = this.options.related?.(lease.task, (this.options.now ?? Date.now)(), this.day);
        const task = related ? Object.freeze({ ...lease.task, related }) : lease.task;
        const result = await Promise.race([
          this.agent.diagnose(task, controller.signal),
          new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })),
        ]);
        if (!controller.signal.aborted) await this.queue.complete(lease, result);
      } catch {
        if (!this.closed) {
          this.markDegraded();
          await this.queue.fail(lease);
        }
      } finally {
        clearInterval(heartbeat);
        clearTimeout(timeout);
        this.active = undefined;
      }
    }
    return count;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.dayTimer);
    clearTimeout(this.scanTimer);
    clearTimeout(this.workerTimer);
    clearTimeout(this.flushTimer);
    this.active?.abort();
    try {
      await Promise.allSettled([this.working, this.scanning, this.flush()]);
      if (this.pendingCount) console.warn('[healing] 关闭时仍有未写入的观测', this.pendingCount);
    } finally {
      await Promise.all([this.store.close(), ...[...(this.investigations?.values() ?? [])].map(desk => desk.close())]);
    }
  }
}
