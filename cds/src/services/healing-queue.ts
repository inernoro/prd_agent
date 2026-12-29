import { createHash, randomUUID } from 'node:crypto';
import type { HealingDiagnosis, HealingEvidence, HealingIssue, HealingPriority, HealingSource, HealingSubmission, HealingTask, ReviewProgress } from '../shared/healing.js';
import { healingRank } from '../shared/healing.js';
import { countActivity, issueSummary, type HealingRow, type HealingStore } from './healing-store.js';

export const LEASE_MS = 5 * 60_000;
export const HEARTBEAT_MS = 60_000;
const RETENTION_MS = 30 * 24 * 3600_000;
const MAX_ATTEMPTS = 3;
const MAX_CONFLICTS = 32;
const RECEIPTS = 64;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export interface HealingSignal {
  source: HealingSource;
  operation: string;
  code: string;
  projectId: string | null;
  branchId?: string;
  /** A dynamic resource discriminator only enters the digest. */
  target?: string;
  priority: HealingPriority;
  noisy?: boolean;
  evidence: HealingEvidence;
}
export function fingerprint(event: HealingSignal) {
  const { projectId, branchId, source, operation, code, target } = event;
  return hash(JSON.stringify([1, projectId, branchId, source, operation, code, target]));
}

export interface HealingLease {
  task: HealingTask;
  token: string;
  expiresAt: number;
}

/** A retry keeps the original write fence, even when other collectors keep appending. */
export interface HealingBatch {
  id: string;
  events: HealingSignal[];
  uncertainRevision?: number;
}
export class HealingReceiptExpired extends Error {}

function finish(row: HealingRow, at: number, state: 'needs-human' | 'diagnosed') {
  row.state = state;
  row.purgeAt = new Date(at + RETENTION_MS);
  delete row.leaseHash;
  delete row.nextAt;
  delete row.rankAt;
}

function enqueue(row: HealingRow, at: number) {
  row.state = 'queued';
  row.queuedAt = row.nextAt = at;
  row.attempts = 0;
  delete row.purgeAt;
}

function apply(row: HealingRow, event: HealingSignal) {
  const { at, requestId } = event.evidence;
  row.count += 1;
  row.firstSeenAt = Math.min(row.firstSeenAt, at);
  row.lastSeenAt = Math.max(row.lastSeenAt, at);
  if (requestId && at >= row.lastSeenAt) row.lastRequestId = requestId;
  row.evidence = [...row.evidence, event.evidence].sort((a, b) => a.at - b.at).slice(-100);
  const burst = row.evidence.filter(item => item.at >= row.lastSeenAt - 300_000).length;
  row.priority = Math.min(row.priority, event.priority, burst >= 10 ? 1 : 3) as HealingPriority;
  if (row.state === 'watching' && (!event.noisy || burst >= 3)) enqueue(row, at);
  // Do not start a new investigation on every refresh of a broken page.
  // A recurrence after the 24 h cooldown admits one new cycle, keeping previous findings.
  if (row.state === 'diagnosed' && !row.history.at(-1)?.diagnosis?.proposal && at - (row.history.at(-1)?.endedAt ?? at) >= 86_400_000
    && (!event.noisy || burst >= 3)) enqueue(row, at);
  if (row.state === 'queued') {
    row.rankAt = healingRank(row.queuedAt!, row.priority);
  }
  if (row.state === 'watching' || row.state === 'diagnosed' || row.state === 'needs-human') {
    row.purgeAt = new Date(row.lastSeenAt + RETENTION_MS);
  }
}

/** In-process pull protocol. An optional project bound at construction applies to every operation. */
export class HealingQueue {
  constructor(private readonly store: HealingStore, private readonly now = Date.now, private readonly projectId?: string) {}

  private allowed(row: { projectId: string | null }) {
    return this.projectId === undefined || row.projectId === this.projectId;
  }

  async append(batch: HealingBatch) {
    const { id: batchId, events: signals } = batch;
    if (!signals.length) return;
    const first = signals[0];
    const id = fingerprint(first);
    if (!this.allowed(first) || signals.some(item => fingerprint(item) !== id)) throw new Error('invalid_healing_batch');
    for (let n = 0; n < MAX_CONFLICTS; n++) {
      const row: HealingRow = await this.store.read(id) ?? {
        id, source: first.source, code: first.code, operation: first.operation, projectId: first.projectId,
        branchId: first.branchId, priority: first.priority, state: 'watching', count: 0,
        firstSeenAt: first.evidence.at, lastSeenAt: first.evidence.at,
        history: [], attempts: 0, evidence: [], revision: 0, recentBatches: [],
      };
      if (row.recentBatches.includes(batchId)) return;
      // Each revision adds at most one receipt. Only retry if a successful write
      // at that revision would still be visible. Do not guess after eviction.
      const attempted = batch.uncertainRevision;
      if (attempted !== undefined && (row.revision < attempted - 1
        || row.revision - attempted >= row.recentBatches.length)) {
        throw new HealingReceiptExpired('healing_receipt_expired');
      }
      row.recentBatches = [...row.recentBatches, batchId].slice(-RECEIPTS);
      Object.assign(row, countActivity(row, signals.map(event => event.evidence)));
      for (const event of signals) apply(row, event);
      row.revision++;
      try {
        if (await this.store.save(row)) return;
      } catch (error) {
        batch.uncertainRevision ??= row.revision;
        throw error;
      }
    }
    throw new Error('healing_busy');
  }

  async success(id: string, at: number) {
    for (let n = 0; n < MAX_CONFLICTS; n++) {
      const row = await this.store.read(id);
      if (!row || !this.allowed(row) || (row.lastSuccessAt ?? 0) >= at) return;
      row.lastSuccessAt = at;
      row.revision++;
      if (await this.store.save(row)) return;
    }
    throw new Error('healing_busy');
  }

  async detail(id: string): Promise<HealingIssue | undefined> {
    const row = await this.store.read(id);
    return row && this.allowed(row) ? { ...issueSummary(row), history: row.history, evidence: row.evidence } : undefined;
  }

  async claim(agent: string): Promise<HealingLease | undefined> {
    for (let n = 0; n < MAX_CONFLICTS; n++) {
      const row = await this.store.next(this.now(), this.projectId);
      if (!row || !this.allowed(row)) return;
      const now = this.now();
      if (row.state === 'diagnosing') {
        const previous = row.history.at(-1)!;
        previous.status = 'expired';
        previous.endedAt = row.nextAt;
        // A dead publisher may already have created a PR. Its successor must reconcile, not publish again.
        if (previous.submission || row.attempts >= MAX_ATTEMPTS) {
          finish(row, now, 'needs-human');
          row.revision++;
          await this.store.save(row);
          continue;
        }
      }
      const attemptId = randomUUID();
      const token = randomUUID();
      row.nextAt = now + LEASE_MS;
      row.leaseHash = hash(token);
      row.state = 'diagnosing';
      row.history = [...row.history.slice(-9), {
        id: attemptId, number: ++row.attempts, agent, startedAt: now, heartbeatAt: now,
        observedCount: row.count, status: 'running' as const,
      }];
      row.revision++;
      if (!await this.store.save(row)) continue;
      const { id, source, projectId, branchId, operation, code, priority, count, firstSeenAt, lastSeenAt, lastSuccessAt } = row;
      const task = Object.freeze({
        id, source, projectId, branchId, operation, code, priority, count, firstSeenAt, lastSeenAt, lastSuccessAt,
        attemptId, mode: 'diagnose-only' as const,
        evidence: Object.freeze(row.evidence.slice(-10).map(item => Object.freeze({ ...item }))),
      });
      return { token, expiresAt: row.nextAt, task };
    }
    return undefined;
  }

  private async update(lease: HealingLease, action: 'heartbeat' | 'complete' | 'fail' | 'block', result?: HealingDiagnosis,
    progress?: ReviewProgress, submission?: HealingSubmission) {
    for (let n = 0; n < MAX_CONFLICTS; n++) {
      const row = await this.store.read(lease.task.id);
      const now = this.now();
      const attempt = row?.history.at(-1);
      if (!row || !this.allowed(row) || row.state !== 'diagnosing' || !attempt || attempt.id !== lease.task.attemptId
        || !row.nextAt || row.nextAt <= now || row.leaseHash !== hash(lease.token)) return false;
      if (action === 'heartbeat') {
        if (submission) {
          if (attempt.submission || attempt.progress !== 'verified') return false;
          attempt.submission = submission;
        }
        if (progress) attempt.progress = progress;
        attempt.heartbeatAt = now;
        row.nextAt = now + LEASE_MS;
      } else {
        attempt.endedAt = now;
        delete row.leaseHash;
        if (action === 'complete' && result) {
          attempt.status = 'completed';
          attempt.diagnosis = result;
          finish(row, now, 'diagnosed');
        } else {
          attempt.status = 'failed';
          if (action === 'block' || attempt.submission || row.attempts >= MAX_ATTEMPTS) finish(row, now, 'needs-human');
          else {
            row.state = 'queued';
            row.nextAt = now + 30_000 * 2 ** (row.attempts - 1);
          }
        }
      }
      row.revision++;
      if (await this.store.save(row, { at: now, hash: hash(lease.token) })) {
        if (action === 'heartbeat') lease.expiresAt = row.nextAt!;
        return true;
      }
    }
    return false;
  }

  heartbeat(lease: HealingLease, progress?: ReviewProgress) { return this.update(lease, 'heartbeat', undefined, progress); }
  prepare(lease: HealingLease, target: HealingSubmission) {
    return this.update(lease, 'heartbeat', undefined, 'submitting', target);
  }
  block(lease: HealingLease) { return this.update(lease, 'block'); }
  fail(lease: HealingLease) { return this.update(lease, 'fail'); }
  complete(lease: HealingLease, result: HealingDiagnosis) { return this.update(lease, 'complete', result); }
}
