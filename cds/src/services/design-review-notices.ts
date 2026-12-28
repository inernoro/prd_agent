import type { DesignReviewNotice, DesignVersion } from '../shared/design-workspace.js';
import type { DesignWorkspaceCommit } from './design-workspace.js';
import { libraryDelta, libraryProjection, type DesignLibraryDelta, type LibraryRow } from './design-library-store.js';
import { mongoReadMeter } from './mongo-read-meter.js';
import { DesignLibraryCheckpoints, type LibraryCheckpoint } from './design-library-checkpoint.js';
import { MongoProjectRevisionStore, REVISION_STREAM_BATCH_SIZE, type ProjectRevisionStore } from './project-revision-store.js';

type Reviewer = { id: string };
type Version = Pick<DesignVersion, 'version' | 'title'>;
type ReviewChange = {
  id: string; version?: Version; frozen?: number; unfreeze?: { version: number };
  reviewRequested?: boolean; reviewers?: Reviewer[]; notifyReviewersAt?: string;
};
type ReviewRevision = { projectId: string; revision: number; design?: ReviewChange };
export interface DesignWorkspaceStore extends ProjectRevisionStore<DesignWorkspaceCommit> {
  loadLibrary?(projectId: string): Promise<{ revision: number; body: string } | undefined>;
  saveLibrary?(projectId: string, revision: number, encode: () => string): Promise<void>;
  readLibrary?(projectId: string, after: number, visit: (row: DesignLibraryDelta) => void): Promise<void>;
  readReviews?(projectId: string, after: number, visit: (row: ReviewRevision) => void): Promise<void>;
}

export class MongoDesignWorkspaceStore extends MongoProjectRevisionStore<DesignWorkspaceCommit> {
  private readonly snapshots = new DesignLibraryCheckpoints(
    () => this.collection(), () => this.derivedCollection<LibraryCheckpoint>('_library_cache'));

  loadLibrary(projectId: string) {
    return this.snapshots.restore(projectId);
  }

  saveLibrary(projectId: string, revision: number, encode: () => string) {
    return this.snapshots.schedule(projectId, revision, encode);
  }

  override async close() {
    await this.snapshots.finish();
    await super.close();
  }

  async readLibrary(projectId: string, after: number, visit: (row: DesignLibraryDelta) => void) {
    const collection = await this.collection();
    const cursor = collection.find<LibraryRow>({ projectId, revision: { $gt: after } }, { projection: libraryProjection })
      .sort({ revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
    await mongoReadMeter.scan('design-library', cursor, row => visit(libraryDelta(row)));
  }

  /** Retain every revision number for continuity, but never read artwork, comments or test runs here. */
  async readReviews(projectId: string, after: number, visit: (row: ReviewRevision) => void) {
    const collection = await this.collection();
    const cursor = collection.find<ReviewRevision>({ projectId, revision: { $gt: after } }, { projection: {
      _id: 0, projectId: 1, revision: 1, 'design.id': 1, 'design.version.version': 1, 'design.version.title': 1,
      'design.frozen': 1, 'design.unfreeze.version': 1, 'design.reviewRequested': 1, 'design.reviewers.id': 1,
      'design.notifyReviewersAt': 1,
    } }).sort({ revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
    await mongoReadMeter.scan('design-reviews', cursor, visit);
  }
}

const reviewNoticeWindow = 60 * 60_000;
const reviewNoticeLimit = 50;
type Notices = Map<string, DesignReviewNotice[]>;

/** Full workspace reads and inbox-only reads must group notices in exactly the same way. */
export function addReviewNotices(notices: Notices, commit: ReviewRevision, reviewers: Reviewer[], version: Version) {
  const { id, notifyReviewersAt: at } = commit.design!;
  if (!at) return;
  for (const reviewer of reviewers) {
    const rows = [...(notices.get(reviewer.id) ?? [])];
    const index = rows.findIndex(row => row.designId === id);
    const mostRecent = rows[index];
    const merge = mostRecent && Date.parse(at) - Date.parse(mostRecent.createdAt) < reviewNoticeWindow;
    if (merge) rows.splice(index, 1);
    rows.unshift({ id: merge ? mostRecent.id : id + '@' + commit.revision, projectId: commit.projectId,
      designId: id, version: version.version, title: version.title, createdAt: merge ? mostRecent.createdAt : at,
      updatedAt: merge && mostRecent.updatedAt > at ? mostRecent.updatedAt : at, occurrences: merge ? mostRecent.occurrences + 1 : 1 });
    notices.set(reviewer.id, rows.slice(0, reviewNoticeLimit));
  }
}

type Entry = { version?: Version; reviewers?: Reviewer[]; frozen?: number; reviewRequested?: boolean };
type Index = { revision: number; entries: Map<string, Entry>; notices: Notices };

function apply(index: Index, row: ReviewRevision) {
  const patch = row.design;
  if (!patch) return;
  const entry = { ...index.entries.get(patch.id) };
  if (patch.version) entry.version = patch.version;
  if (patch.frozen !== undefined) entry.frozen = patch.frozen;
  if (patch.unfreeze) delete entry.frozen;
  if (patch.reviewRequested !== undefined) {
    entry.reviewRequested = patch.reviewRequested && entry.frozen !== entry.version?.version;
  }
  if (patch.reviewers !== undefined) entry.reviewers = patch.reviewers;
  if (patch.notifyReviewersAt && entry.reviewRequested) {
    addReviewNotices(index.notices, row, entry.reviewers ?? [], entry.version!);
  }
  index.entries.set(patch.id, entry);
}

export class DesignReviewIndex {
  private readonly latest = new Map<string, Index>();
  private readonly cold = new Map<string, Promise<Index>>();

  private async refresh(projectId: string, read: NonNullable<DesignWorkspaceStore['readReviews']>) {
    const prior = this.latest.get(projectId);
    let next: Index | undefined;
    await read(projectId, prior?.revision ?? 0, row => {
      next ??= { revision: prior?.revision ?? 0, entries: new Map(prior?.entries), notices: new Map(prior?.notices) };
      if (row.projectId !== projectId || row.revision !== next.revision + 1) throw new Error('Design revision history is inconsistent');
      apply(next, row);
      next.revision = row.revision;
    });
    const cached = this.latest.get(projectId);
    if (cached && (!next || cached.revision >= next.revision)) return cached;
    const complete: Index = next ?? { revision: 0, entries: new Map(), notices: new Map() };
    this.latest.set(projectId, complete);
    return complete;
  }

  async list(projectId: string, actorId: string, read: NonNullable<DesignWorkspaceStore['readReviews']>) {
    const pending = this.cold.get(projectId);
    if (pending) await pending;
    // A caller arriving during cold load must check for later removals before returning notices.
    const task = this.refresh(projectId, read);
    if (!this.latest.has(projectId)) this.cold.set(projectId, task);
    try {
      const index = await task;
      return (index.notices.get(actorId) ?? []).filter(notice =>
        index.entries.get(notice.designId)?.reviewers?.some(reviewer => reviewer.id === actorId));
    } finally {
      if (this.cold.get(projectId) === task) this.cold.delete(projectId);
    }
  }
}
