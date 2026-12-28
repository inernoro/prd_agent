import type { DesignReviewer, DesignReviewNotice, DesignVersion } from '../shared/design-workspace.js';
import type { DesignWorkspaceCommit } from './design-workspace.js';
import { libraryDelta, libraryProjection, type DesignLibraryDelta, type LibraryRow } from './design-library-store.js';
import { mongoReadMeter } from './mongo-read-meter.js';
import { DesignLibraryCheckpoints, type LibraryCheckpoint } from './design-library-checkpoint.js';
import { MongoProjectRevisionStore, REVISION_STREAM_BATCH_SIZE, type ProjectRevisionStore } from './project-revision-store.js';

type Membership = (projectId: string) => DesignReviewer | undefined;
export type ReviewDirectory = Map<string, Promise<Membership>>;

/** Only the account read is shared within this poll. Membership is project-specific. */
export function projectReviewerLookup(load: (actorId: string) => Promise<Membership>) {
  return async (projectId: string, actorId: string, directory?: ReviewDirectory) => {
    let account = directory?.get(actorId);
    if (!account) {
      account = load(actorId);
      directory?.set(actorId, account);
    }
    return (await account)(projectId);
  };
}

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
  readReviewsMany?(windows: ReadonlyMap<string, number>, visit: (row: ReviewRevision) => void): Promise<void>;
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

  readReviews(projectId: string, after: number, visit: (row: ReviewRevision) => void) {
    return this.readReviewsMany(new Map([[projectId, after]]), visit);
  }

  /** A bounded union of index ranges, one cursor for the authorized projects of this request. */
  async readReviewsMany(windows: ReadonlyMap<string, number>, visit: (row: ReviewRevision) => void) {
    if (!windows.size) return;
    const collection = await this.collection();
    const ranges = Array.from(windows, ([projectId, after]) => ({ projectId, revision: { $gt: after } }));
    // Keep the ordered stream and the same narrow projection, even on the first read.
    const projection = {
      _id: 0, projectId: 1, revision: 1, 'design.id': 1, 'design.version.version': 1, 'design.version.title': 1,
      'design.frozen': 1, 'design.unfreeze.version': 1, 'design.reviewRequested': 1, 'design.reviewers.id': 1,
      'design.notifyReviewersAt': 1,
    };
    const size = 64;
    for (let i = 0; i < ranges.length; i += size) {
      const batch = ranges.slice(i, i + size);
      const filter = batch.length === 1 ? batch[0] : { $or: batch };
      const cursor = collection.find<ReviewRevision>(filter, { projection })
        .sort({ projectId: 1, revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
      await mongoReadMeter.scan('design-reviews', cursor, visit);
    }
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
  private readonly cold = new Map<string, Promise<void>>();

  private async refresh(ids: Set<string>, store: DesignWorkspaceStore) {
    // Freeze the starting revisions. Never expose rows until all cursors completed.
    const base = new Map(Array.from(ids, id => [id, this.latest.get(id)] as const));
    const windows = new Map(Array.from(base, ([id, index]) => [id, index?.revision ?? 0]));
    const drafts = new Map<string, Index>();
    const visit = (row: ReviewRevision) => {
      const id = row.projectId;
      const prior = drafts.get(id) ?? base.get(id);
      if (!base.has(id) || row.revision !== (prior?.revision ?? 0) + 1) throw new Error('Design revision history is inconsistent');
      let next = drafts.get(id);
      if (!next) {
        next = { revision: prior?.revision ?? 0, entries: new Map(prior?.entries), notices: new Map(prior?.notices) };
        drafts.set(id, next);
      }
      apply(next, row);
      next.revision = row.revision;
    };
    if (store.readReviewsMany) await store.readReviewsMany(windows, visit);
    else await Promise.all(Array.from(windows, ([id, after]) => store.readReviews!(id, after, row => {
      if (row.projectId !== id) throw new Error('Design revision history is inconsistent');
      visit(row);
    })));
    for (const id of ids) {
      const next = drafts.get(id), cached = this.latest.get(id);
      if (cached && (!next || cached.revision >= next.revision)) continue;
      this.latest.set(id, next ?? { revision: 0, entries: new Map(), notices: new Map() });
    }
  }

  async list(scope: readonly { projectId: string; actor: { id: string } }[], store: DesignWorkspaceStore) {
    if (!scope.length) return [];
    const ids = new Set(scope.map(item => item.projectId));
    // A later request must recheck removals after a shared cold load. A failed
    // scan in another scope cannot replace this request's own authorized read.
    for (;;) {
      const pending = new Set(Array.from(ids, id => this.cold.get(id)).filter(task => task !== undefined));
      if (!pending.size) break;
      await Promise.allSettled(pending);
    }
    const task = this.refresh(ids, store);
    for (const id of ids) if (!this.latest.has(id)) this.cold.set(id, task);
    try {
      await task;
      return scope.flatMap(({ projectId, actor }) => {
        const index = this.latest.get(projectId)!;
        return (index.notices.get(actor.id) ?? []).filter(notice =>
          index.entries.get(notice.designId)?.reviewers?.some(reviewer => reviewer.id === actor.id));
      });
    } finally {
      for (const id of ids) if (this.cold.get(id) === task) this.cold.delete(id);
    }
  }
}
