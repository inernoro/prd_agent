import { createHash } from 'node:crypto';
import { improvementPageSize as pageSize, readImprovement, type ImprovementInput, type ImprovementPage, type ImprovementReceipt,
  type ImprovementRecord, type ImprovementScenario } from '../shared/improvements.js';
import { PROJECT_REVISION_BATCH_SIZE, type RevisionWindowStore } from './project-revision-store.js';

// One append-only stream in a dedicated collection/directory. No project selection.
const stream = 'cds';
export interface ImprovementCommit {
  projectId: string;
  revision: number;
  publishedAt: number;
  digest: string;
  input: ImprovementInput;
}

const digestOf = (input: ImprovementInput) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

function readRecord(commit: ImprovementCommit, revision: number): ImprovementRecord {
  const { publishedAt, digest } = commit;
  const input = readImprovement(commit.input, publishedAt);
  if (commit.projectId !== stream || commit.revision !== revision || !Number.isSafeInteger(publishedAt)
    || publishedAt < 1 || publishedAt > 8_640_000_000_000_000 || !input || digestOf(input) !== digest) {
    throw new Error('invalid improvement revision');
  }
  return { ...input, revision, publishedAt, digest };
}

function newest(a: ImprovementRecord, b: ImprovementRecord) {
  return b.after.to - a.after.to || b.revision - a.revision;
}

export class ImprovementsService {
  // Keep only the replay index, current scenarios and newest page in memory.
  private readonly revisions = new Map<string, number>();
  private readonly latest = new Map<ImprovementScenario, ImprovementRecord>();
  private readonly recent: ImprovementRecord[] = [];
  private refreshing?: Promise<void>;

  constructor(private readonly store: RevisionWindowStore<ImprovementCommit>) {}

  private refresh(): Promise<void> {
    return this.refreshing ??= this.update().finally(() => { this.refreshing = undefined; });
  }

  private remember(record: ImprovementRecord) {
    // A concurrent scan may already have observed the same successful append.
    const prior = this.revisions.get(record.digest);
    if (prior === record.revision) return;
    if (prior || record.revision !== this.revisions.size + 1) throw new Error('inconsistent improvement revision');
    this.revisions.set(record.digest, record.revision);
    const old = this.latest.get(record.scenario);
    if (!old || newest(record, old) < 0) this.latest.set(record.scenario, record);
    this.recent.unshift(record);
    if (this.recent.length > pageSize) this.recent.pop();
  }

  private async update() {
    // Overlap the known head so an unavailable or replaced store cannot look like a quiet one.
    let head = this.revisions.size;
    if (head) {
      const [previous, next] = await this.store.readWindow(stream, head - 1, 2);
      if (!previous || this.revisions.get(readRecord(previous, head).digest) !== head) throw new Error('missing improvement head');
      if (!next) return;
      this.remember(readRecord(next, ++head));
    }
    for (;;) {
      const rows = await this.store.readWindow(stream, head, PROJECT_REVISION_BATCH_SIZE);
      for (const row of rows) this.remember(readRecord(row, ++head));
      if (rows.length < PROJECT_REVISION_BATCH_SIZE) return;
    }
  }

  private async range(after: number, count: number): Promise<ImprovementRecord[]> {
    const rows = await this.store.readWindow(stream, after, count);
    if (rows.length !== count) throw new Error('missing improvement revision');
    return rows.map((row, i) => {
      const record = readRecord(row, after + i + 1);
      if (this.revisions.get(record.digest) !== record.revision) throw new Error('changed improvement revision');
      return record;
    });
  }

  async page(before?: number): Promise<ImprovementPage> {
    await this.refresh();
    const revision = this.revisions.size;
    const end = before === undefined ? revision : Math.min(revision, before - 1);
    const after = Math.max(0, end - pageSize);
    const records = end === revision ? structuredClone(this.recent)
      : end ? (await this.range(after, end - after)).reverse() : [];
    const latest = before === undefined ? structuredClone([...this.latest.values()].sort(newest)) : [];
    return { revision, latest, records, nextBefore: after ? after + 1 : null };
  }

  async publish(data: unknown, authorize: () => Promise<void>): Promise<ImprovementReceipt | null> {
    const input = readImprovement(data);
    if (!input) return null;
    const digest = digestOf(input);
    // An atomic create on the same revision serializes writers, including different processes.
    // Re-read the winner on contention. A failed or ambiguous write is never retried here.
    let lastAttempt = 0;
    for (;;) {
      await this.refresh();
      const prior = this.revisions.get(digest);
      if (prior) return { record: (await this.range(prior - 1, 1))[0], reused: true };
      const revision = this.revisions.size + 1;
      if (revision === lastAttempt) throw new Error('unreadable improvement revision');
      lastAttempt = revision;
      await authorize();
      const publishedAt = Date.now();
      const commit = { projectId: stream, revision, publishedAt, digest, input };
      if (await this.store.append(commit)) {
        const record = readRecord(commit, revision);
        this.remember(record);
        return { record: structuredClone(record), reused: false };
      }
      // A scan that started before the competing insert may have missed the winner.
      await this.refreshing;
    }
  }
}
