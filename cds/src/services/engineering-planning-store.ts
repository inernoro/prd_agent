import {
  FileProjectRevisionStore, MongoProjectRevisionStore, PROJECT_REVISION_BATCH_SIZE, type ProjectRevisionAsset, type ProjectRevisionStore,
} from './project-revision-store.js';
import type {
  PlanningDebt, PlanningDecision, PlanningEvent, PlanningMilestone, PlanningPlan, PlanningProposal, PlanningReceipt,
} from '../shared/engineering-planning.js';
import { planningPullRequestKey, type PlanningPullRequestSnapshot } from './engineering-planning-pull-requests.js';
import type { PlanningNoticeRecord } from './engineering-planning-checkup.js';

export type PlanningEvidenceAsset = ProjectRevisionAsset;
export type EngineeringPlanningCommandRequest = { key: string; fingerprint: string; receipt: PlanningReceipt };
// Private revision data, never part of a planning board, event or command receipt.
export type DecisionConfirmation = {
  proposalId: string; expectedVersion: number; requestId: string; issuerId: string;
  ticketHash: string; expiresAt: string; confirmedDecisionId?: string;
};

export interface EngineeringPlanningCommit {
  projectId: string;
  revision: number;
  request?: EngineeringPlanningCommandRequest | { key: string; internal: true };
  debts: PlanningDebt[];
  decisions: PlanningDecision[];
  milestones?: PlanningMilestone[];
  plans: PlanningPlan[];
  proposals: PlanningProposal[];
  decisionConfirmation?: DecisionConfirmation;
  events: PlanningEvent[];
  assets?: PlanningEvidenceAsset[];
  pullRequests?: PlanningPullRequestSnapshot[];
  notices?: PlanningNoticeRecord[];
  duplicateBaselineRevision?: number;
  reportedDuplicatePairs?: string[];
}

/** A revision publishes a command receipt or a GitHub observation together with changes. */
export interface EngineeringPlanningStore extends ProjectRevisionStore<EngineeringPlanningCommit> {
  /** Visit every non-PR change in order. Only publish the draft once the PR snapshots are complete. */
  scanPlanning?(projectId: string, through: number | undefined, visit: (row: EngineeringPlanningCommit) => void):
    Promise<Map<string, PlanningPullRequestSnapshot>>;
}

type PlanningIndexRow = Omit<EngineeringPlanningCommit, 'pullRequests'> & {
  pullRequests?: Pick<PlanningPullRequestSnapshot, 'repository' | 'number'>[];
};
type SnapshotRow = Pick<EngineeringPlanningCommit, 'projectId' | 'revision' | 'pullRequests'>;
const planningFields = {
  projectId: 1, revision: 1, request: 1, debts: 1, decisions: 1, milestones: 1, plans: 1, proposals: 1, events: 1,
  notices: 1, duplicateBaselineRevision: 1, reportedDuplicatePairs: 1, decisionConfirmation: 1,
} satisfies Record<Exclude<keyof EngineeringPlanningCommit, 'assets' | 'pullRequests'>, 1>;

export class FileEngineeringPlanningStore extends FileProjectRevisionStore<EngineeringPlanningCommit> {}

export class MongoEngineeringPlanningStore extends MongoProjectRevisionStore<EngineeringPlanningCommit> {
  constructor(uri: string, database: string) {
    super(uri, database, 'cds_engineering_planning_commits');
  }

  // Each PR row replaces its entire prior snapshot, including the growing check map.
  // Read only identities on the first pass. The unique (projectId, revision) index
  // lets us retrieve exactly the winning immutable revisions, even for an old cursor.
  async scanPlanning(projectId: string, through: number | undefined, visit: (row: EngineeringPlanningCommit) => void) {
    const collection = await this.collection();
    const revision = through === undefined ? { $gt: 0 } : { $gt: 0, $lte: through };
    const cursor = collection.find<PlanningIndexRow>({ projectId, revision }, {
      projection: { _id: 0, ...planningFields, 'assets.id': 1, 'assets.mime': 1,
        'pullRequests.repository': 1, 'pullRequests.number': 1 },
    }).sort({ revision: 1 }).batchSize(PROJECT_REVISION_BATCH_SIZE);
    const latest = new Map<string, number>();
    for await (const { pullRequests, ...row } of cursor) {
      visit(row);
      for (const pr of pullRequests ?? []) latest.set(planningPullRequestKey(pr.repository, pr.number), row.revision);
    }

    const revisions = [...new Set(latest.values())].sort((a, b) => a - b);
    const snapshots = new Map<string, PlanningPullRequestSnapshot>();
    const batch = 128;
    for (let offset = 0; offset < revisions.length; offset += batch) {
      const ids = revisions.slice(offset, offset + batch);
      const pending = new Set(ids);
      const rows = collection.find<SnapshotRow>({ projectId, revision: { $in: ids } }, {
        projection: { _id: 0, projectId: 1, revision: 1, pullRequests: 1 },
      }).batchSize(PROJECT_REVISION_BATCH_SIZE);
      for await (const row of rows) {
        if (row.projectId !== projectId || !pending.delete(row.revision)) throw new Error('Planning snapshot mismatch');
        for (const pr of row.pullRequests ?? []) {
          const key = planningPullRequestKey(pr.repository, pr.number);
          if (latest.get(key) === row.revision) snapshots.set(key, pr);
        }
      }
      if (pending.size) throw new Error('Planning snapshot is incomplete');
    }
    if (snapshots.size !== latest.size) throw new Error('Planning snapshot is incomplete');
    // Map iteration follows first appearance, including when a later row updates a key.
    const ordered = new Map<string, PlanningPullRequestSnapshot>();
    for (const key of latest.keys()) ordered.set(key, snapshots.get(key)!);
    return ordered;
  }
}
