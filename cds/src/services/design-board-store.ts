import type { BoardProjectState, DesignBoardCommit, DesignBoardStore } from './design-board.js';
import { mongoReadMeter } from './mongo-read-meter.js';
import { MongoProjectRevisionStore, PROJECT_REVISION_BATCH_SIZE, REVISION_STREAM_BATCH_SIZE } from './project-revision-store.js';

type IndexRow = Omit<DesignBoardCommit, 'board'> & { board?: { id: string } };
type Body = Pick<DesignBoardCommit, 'revision' | 'projectId' | 'board'>;

/**
 * Board commits are immutable, full snapshots. Keep the receipt of every edit,
 * but only transfer the last live snapshot of each board on a cold open.
 * Historical handoffs still use the inherited revision reader.
 */
export class MongoDesignBoardStore extends MongoProjectRevisionStore<DesignBoardCommit> implements DesignBoardStore {
  async readCurrent(projectId: string): Promise<BoardProjectState> {
    const collection = await this.collection();
    const index = collection.find<IndexRow>({ projectId, revision: { $gt: 0 } }, {
      projection: { _id: 0, projectId: 1, revision: 1, request: 1, deletedBoardId: 1, 'board.id': 1 },
    }).sort({ revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
    const latest = new Map<string, number>();
    const deletedBoardIds = new Set<string>();
    const boardCommitLocations = new Map<string, { storeProjectId: string; commitRevision: number }>();
    const requests: BoardProjectState['requests'] = new Map();
    let revision = 0;
    await mongoReadMeter.scan('design-board-index', index, row => {
      if (row.projectId !== projectId || row.revision !== revision + 1) throw new Error('Board revision history is inconsistent');
      revision = row.revision;
      if (row.request?.key) requests.set(row.request.key, row.request);
      if (row.deletedBoardId) {
        latest.delete(row.deletedBoardId);
        boardCommitLocations.delete(row.deletedBoardId);
        deletedBoardIds.add(row.deletedBoardId);
      } else if (row.board) {
        if (!row.board.id) throw new Error('Board revision has no identifier');
        latest.set(row.board.id, revision);
        boardCommitLocations.set(row.board.id, { storeProjectId: projectId, commitRevision: revision });
        deletedBoardIds.delete(row.board.id);
      }
    });

    // Pin the exact revisions observed above, even if a writer appends while
    // reading bodies. A missing, duplicate or mismatched body invalidates the load.
    const bodies: BoardProjectState['boards'] = new Map();
    const versions = [...latest.values()];
    for (let i = 0; i < versions.length; i += PROJECT_REVISION_BATCH_SIZE) {
      const pending = new Set(versions.slice(i, i + PROJECT_REVISION_BATCH_SIZE));
      const cursor = collection.find<Body>({ projectId, revision: { $in: [...pending] } }, {
        projection: { _id: 0, projectId: 1, revision: 1, board: 1 },
      }).batchSize(2);
      await mongoReadMeter.scan('cds_design_board_commits', cursor, row => {
        if (row.projectId !== projectId || !row.board || latest.get(row.board.id) !== row.revision || !pending.delete(row.revision)) {
          throw new Error('Board snapshot does not match the requested revision');
        }
        bodies.set(row.board.id, row.board);
      });
      if (pending.size) throw new Error('Board revision snapshot is missing');
    }
    // Preserve insertion order, including delete and recreate, independent of query order.
    const boards: BoardProjectState['boards'] = new Map();
    for (const id of latest.keys()) boards.set(id, bodies.get(id)!);
    return { revision, boards, requests, deletedBoardIds, boardCommitLocations };
  }
}
