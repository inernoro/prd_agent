import type { ISplitMongoCollection, ISplitMongoHandle } from '../../src/infra/state-store/mongo-split-store.js';
import type { StoredAcceptanceTask } from '../../src/acceptance-types.js';
import type { BranchEntry, CdsState, DeploymentRun, DeploymentVersion, GithubWebhookDelivery, Project, ProjectActivityLog, SelfUpdateRecord, PersistedDeploymentIntent } from '../../src/types.js';

export function emptyState(): CdsState {
  return {
    routingRules: [],
    buildProfiles: [],
    branches: {},
    nextPortIndex: 0,
    logs: {},
    defaultBranch: null,
    customEnv: {},
    infraServices: [],
    previewMode: 'multi',
    projects: [],
  };
}

export class FakeSplitCollection<TDoc extends { _id: string }> implements ISplitMongoCollection<TDoc> {
  docs = new Map<string, TDoc>();
  bulkWrites: unknown[][] = [];
  replaceWrites: TDoc[] = [];
  findCalls = 0;
  bulkWriteGate: Promise<void> | null = null;
  failNextBulkWrite: Error | null = null;

  async findOne(filter: { _id: string }, _options?: Parameters<ISplitMongoCollection<TDoc>['findOne']>[1]): Promise<TDoc | null> {
    return this.docs.get(filter._id) || null;
  }

  find(): { toArray(): Promise<TDoc[]> } {
    this.findCalls++;
    return { toArray: async () => [...this.docs.values()] };
  }

  async replaceOne(filter: { _id: string }, doc: TDoc, _options?: Parameters<ISplitMongoCollection<TDoc>['replaceOne']>[2]): Promise<void> {
    this.docs.set(filter._id, doc);
    this.replaceWrites.push(doc);
  }

  async deleteOne(filter: { _id: string }): Promise<void> {
    this.docs.delete(filter._id);
  }

  async bulkWrite(operations: Array<unknown>, _options?: { ignoreUndefined: boolean }): Promise<void> {
    if (this.bulkWriteGate) {
      const gate = this.bulkWriteGate;
      this.bulkWriteGate = null;
      await gate;
    }
    if (this.failNextBulkWrite) {
      const err = this.failNextBulkWrite;
      this.failNextBulkWrite = null;
      throw err;
    }
    this.bulkWrites.push(operations);
    for (const op of operations as Array<any>) {
      if (op.insertOne) {
        const doc = op.insertOne.document;
        if (this.docs.has(doc._id)) throw Error('duplicate key');
        this.docs.set(doc._id, doc);
      } else if (op.replaceOne) {
        this.docs.set(op.replaceOne.filter._id, op.replaceOne.replacement);
      } else if (op.deleteOne) {
        this.docs.delete(op.deleteOne.filter._id);
      }
    }
  }

  async countDocuments(): Promise<number> {
    return this.docs.size;
  }
}

export class FakeSplitHandle implements ISplitMongoHandle {
  history = new FakeSplitCollection<import('../../src/infra/state-store/state-history.js').HistoryPart>();
  auth = new FakeSplitCollection<import('../../src/infra/state-store/state-history.js').HistoryPart>();
  migrationAuthCollection() { return this.auth; }
  historyPartsCollection() { return this.history; }
  global = new FakeSplitCollection<{ _id: string; state: Omit<CdsState, 'projects' | 'branches'>; updatedAt: string }>();
  projects = new FakeSplitCollection<{ _id: string; doc: Project; updatedAt: string }>();
  branches = new FakeSplitCollection<{ _id: string; projectId: string; doc: BranchEntry; updatedAt: string }>();
  deploymentRuns = new FakeSplitCollection<{ _id: string; projectId: string; branchId: string; doc: DeploymentRun; executionIntent?: PersistedDeploymentIntent; updatedAt: string }>();
  deploymentVersions = new FakeSplitCollection<{ _id: string; projectId: string; doc: DeploymentVersion; updatedAt: string }>();
  selfUpdateHistory = new FakeSplitCollection<{ _id: string; ts: string; doc: SelfUpdateRecord; updatedAt: string }>();
  webhookDeliveries = new FakeSplitCollection<{ _id: string; receivedAt: string; doc: GithubWebhookDelivery; updatedAt: string }>();
  activityLogs = new FakeSplitCollection<{ _id: string; projectId: string; at: string; doc: ProjectActivityLog; updatedAt: string }>();
  acceptanceTasks = new FakeSplitCollection<{ _id: string; projectId: string; doc: StoredAcceptanceTask; updatedAt: string }>();

  async connect(): Promise<void> {}
  globalCollection() { return this.global; }
  projectsCollection() { return this.projects; }
  branchesCollection() { return this.branches; }
  deploymentRunsCollection() { return this.deploymentRuns; }
  deploymentVersionsCollection() { return this.deploymentVersions; }
  selfUpdateHistoryCollection() { return this.selfUpdateHistory; }
  webhookDeliveriesCollection() { return this.webhookDeliveries; }
  activityLogsCollection() { return this.activityLogs; }
  acceptanceTasksCollection() { return this.acceptanceTasks; }
  async close(): Promise<void> {}
  async ping(): Promise<boolean> { return true; }
}
