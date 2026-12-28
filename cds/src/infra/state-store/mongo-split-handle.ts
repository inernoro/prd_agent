import { mongoReadMeter } from '../../services/mongo-read-meter.js';
/**
 * RealMongoSplitHandle — production impl of ISplitMongoHandle wrapping
 * the `mongodb` driver. 配 mongo-split-store.ts 使用，单独成文件方便单测
 * mock。
 *
 * Database 与 RealMongoHandle 共享（默认 'cds_state_db'），独立 collection:
 * cds_global_state / cds_projects / cds_branches / cds_self_update_history /
 * cds_webhook_deliveries / cds_activity_logs / cds_acceptance_tasks。
 */

import { MongoClient, type Db, type Collection } from 'mongodb';
import type {
  BranchEntry,
  DeploymentRun,
  PersistedDeploymentIntent,
  DeploymentVersion,
  GithubWebhookDelivery,
  Project,
  ProjectActivityLog,
  SelfUpdateRecord,
} from '../../types.js';
import type { CapacityRow, CapacityScope } from '../../services/state-capacity.js';
import type { HistoryPart } from './state-history.js';
import type { WindowPart } from './release-log-windows.js';
import type { StoredAcceptanceTask } from '../../acceptance-types.js';
import type {
  GlobalRest,
  GlobalUpdate,
  ProjectKeyStamp,
  ISplitMongoCollection,
  ISplitMongoHandle,
} from './mongo-split-store.js';

export interface MongoSplitHandleOptions {
  uri: string;
  databaseName?: string;
  globalCollectionName?: string;
  projectsCollectionName?: string;
  branchesCollectionName?: string;
  selfUpdateHistoryCollectionName?: string;
  deploymentRunsCollectionName?: string;
  deploymentVersionsCollectionName?: string;
  webhookDeliveriesCollectionName?: string;
  activityLogsCollectionName?: string;
  acceptanceTasksCollectionName?: string;
  connectTimeoutMs?: number;
}

interface GlobalDoc {
  _id: string;
  state: GlobalRest;
  updatedAt: string;
}

interface ProjectDoc {
  _id: string;
  doc: Project;
  updatedAt: string;
}

interface BranchDoc {
  _id: string;
  projectId: string;
  doc: BranchEntry;
  updatedAt: string;
}

interface SelfUpdateHistoryDoc {
  _id: string;
  ts: string;
  doc: SelfUpdateRecord;
  updatedAt: string;
}

interface DeploymentRunDoc {
  _id: string;
  projectId: string;
  branchId: string;
  doc: DeploymentRun;
  executionIntent?: PersistedDeploymentIntent;
  updatedAt: string;
}

interface DeploymentVersionDoc {
  _id: string;
  projectId: string;
  doc: DeploymentVersion;
  updatedAt: string;
}

interface WebhookDeliveryDoc {
  _id: string;
  receivedAt: string;
  doc: GithubWebhookDelivery;
  updatedAt: string;
}

interface ActivityLogDoc {
  _id: string;
  projectId: string;
  at: string;
  doc: ProjectActivityLog;
  updatedAt: string;
}

interface AcceptanceTaskDoc {
  _id: string;
  projectId: string;
  doc: StoredAcceptanceTask;
  updatedAt: string;
}

export class RealMongoSplitHandle implements ISplitMongoHandle {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private globalCol: Collection<GlobalDoc> | null = null;
  private projectsCol: Collection<ProjectDoc> | null = null;
  private branchesCol: Collection<BranchDoc> | null = null;
  private selfUpdateHistoryCol: Collection<SelfUpdateHistoryDoc> | null = null;
  private deploymentRunsCol: Collection<DeploymentRunDoc> | null = null;
  private deploymentVersionsCol: Collection<DeploymentVersionDoc> | null = null;
  private webhookDeliveriesCol: Collection<WebhookDeliveryDoc> | null = null;
  private activityLogsCol: Collection<ActivityLogDoc> | null = null;
  private acceptanceTasksCol: Collection<AcceptanceTaskDoc> | null = null;

  private readonly uri: string;
  private readonly databaseName: string;
  private readonly globalName: string;
  private readonly projectsName: string;
  private readonly branchesName: string;
  private readonly selfUpdateHistoryName: string;
  private readonly deploymentRunsName: string;
  private readonly deploymentVersionsName: string;
  private readonly webhookDeliveriesName: string;
  private readonly activityLogsName: string;
  private readonly acceptanceTasksName: string;
  private readonly connectTimeoutMs: number;

  constructor(opts: MongoSplitHandleOptions) {
    this.uri = opts.uri;
    this.databaseName = opts.databaseName || 'cds_state_db';
    this.globalName = opts.globalCollectionName || 'cds_global_state';
    this.projectsName = opts.projectsCollectionName || 'cds_projects';
    this.branchesName = opts.branchesCollectionName || 'cds_branches';
    this.selfUpdateHistoryName = opts.selfUpdateHistoryCollectionName || 'cds_self_update_history';
    this.deploymentRunsName = opts.deploymentRunsCollectionName || 'cds_deployment_runs';
    this.deploymentVersionsName = opts.deploymentVersionsCollectionName || 'cds_deployment_versions';
    this.webhookDeliveriesName = opts.webhookDeliveriesCollectionName || 'cds_webhook_deliveries';
    this.activityLogsName = opts.activityLogsCollectionName || 'cds_activity_logs';
    this.acceptanceTasksName = opts.acceptanceTasksCollectionName || 'cds_acceptance_tasks';
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
  }

  async connect(): Promise<void> {
    if (this.client) return;
    // 失败必须把 client 复位（Codex PR #1275 P1）：此前先赋值再 await connect()，
    // 一旦连接失败，client 已挂在实例上而 db/collections 全空——下一次 connect()
    // 被 `if (this.client) return` 直接短路，之后任何取集合都抛
    // 「MongoSplitHandle not connected」。启动期退避重试因此完全失效：重试几次
    // 都在同一个半死的 handle 上打转，mongo 就算恢复了也连不上。
    const client = new MongoClient(this.uri, {
      serverSelectionTimeoutMS: this.connectTimeoutMs,
      connectTimeoutMS: this.connectTimeoutMs,
      timeoutMS: 30_000,
    });
    try {
      await client.connect();
    } catch (err) {
      // 关掉半开的连接再抛，避免 socket 泄漏；实例状态保持「未连接」，
      // 下一次 connect() 会真的再连一次。
      await client.close().catch(() => undefined);
      throw err;
    }
    this.client = client;
    this.db = this.client.db(this.databaseName);
    // Retire predecessor pages only after the new owner pointer is durable.
    const durable = { writeConcern: { w: 'majority' as const, j: true } };
    this.globalCol = this.db.collection<GlobalDoc>(this.globalName, durable);
    this.projectsCol = this.db.collection<ProjectDoc>(this.projectsName, durable);
    this.branchesCol = this.db.collection<BranchDoc>(this.branchesName);
    this.selfUpdateHistoryCol = this.db.collection<SelfUpdateHistoryDoc>(this.selfUpdateHistoryName);
    this.deploymentRunsCol = this.db.collection<DeploymentRunDoc>(this.deploymentRunsName);
    this.deploymentVersionsCol = this.db.collection<DeploymentVersionDoc>(this.deploymentVersionsName);
    this.webhookDeliveriesCol = this.db.collection<WebhookDeliveryDoc>(this.webhookDeliveriesName);
    this.activityLogsCol = this.db.collection<ActivityLogDoc>(this.activityLogsName);
    this.acceptanceTasksCol = this.db.collection<AcceptanceTaskDoc>(this.acceptanceTasksName);
  }

  async recordProjectKeyUse(projectId: string, stamp: ProjectKeyStamp, updatedAt: string): Promise<boolean> {
    if (!this.projectsCol) throw new Error('MongoSplitHandle not connected');
    const result = await this.projectsCol.updateOne(
      { _id: projectId, 'doc.agentKeys': { $elemMatch: { id: stamp.id, hash: stamp.hash, revokedAt: null } } },
      { $set: { 'doc.agentKeys.$.lastUsedAt': stamp.lastUsedAt, updatedAt } },
      { upsert: false },
    );
    if (!result.acknowledged) throw new Error('Project key use was not acknowledged');
    return result.matchedCount === 1;
  }

  async updateGlobal(filter: { _id: string; updatedAt: string }, update: GlobalUpdate): Promise<boolean> {
    if (!this.globalCol) throw new Error('MongoSplitHandle not connected');
    const result = await this.globalCol.updateOne(filter, update, { upsert: false });
    return result.acknowledged && result.matchedCount === 1;
  }

  async capacityPage(scope: CapacityScope, after: string | undefined, limit: number): Promise<CapacityRow[]> {
    if (!this.db) throw new Error('MongoSplitHandle not connected');
    const name = { global: this.globalName, projects: this.projectsName, branches: this.branchesName,
      deploymentRuns: this.deploymentRunsName, deploymentVersions: this.deploymentVersionsName,
      acceptanceTasks: this.acceptanceTasksName }[scope];
    return this.db.collection(name).aggregate<CapacityRow>([
      ...(after === undefined ? [] : [{ $match: { _id: { $gt: after } } }]),
      { $sort: { _id: 1 } }, { $limit: limit },
      { $project: { _id: 1, bytes: { $bsonSize: '$$ROOT' } } },
    ], { hint: '_id_', maxTimeMS: 1500, timeoutMS: 2500 }).toArray();
  }

  migrationAuthCollection(): ISplitMongoCollection<HistoryPart> {
    if (!this.db) throw new Error('MongoSplitHandle not connected');
    const name = this.globalName === 'cds_global_state' ? 'cds_migration_auth' : this.globalName + '_migration_auth';
    return this.adaptCollection(this.db.collection<HistoryPart>(name, { writeConcern: { w: 'majority', j: true } }));
  }

  historyPartsCollection(): ISplitMongoCollection<HistoryPart> {
    if (!this.db) throw new Error('MongoSplitHandle not connected');
    const name = this.globalName === 'cds_global_state' ? 'cds_state_history' : this.globalName + '_history';
    return this.adaptCollection(this.db.collection<HistoryPart>(name, { writeConcern: { w: 'majority', j: true } }));
  }

  releaseLogWindowsCollection(): ISplitMongoCollection<WindowPart> {
    if (!this.db) throw new Error('MongoSplitHandle not connected');
    const name = this.globalName === 'cds_global_state' ? 'cds_release_log_windows' : this.globalName + '_release_log_windows';
    return this.adaptCollection(this.db.collection<WindowPart>(name, { writeConcern: { w: 'majority', j: true } }));
  }

  globalCollection(): ISplitMongoCollection<GlobalDoc> {
    if (!this.globalCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.globalCol);
  }

  projectsCollection(): ISplitMongoCollection<ProjectDoc> {
    if (!this.projectsCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.projectsCol);
  }

  branchesCollection(): ISplitMongoCollection<BranchDoc> {
    if (!this.branchesCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.branchesCol);
  }

  selfUpdateHistoryCollection(): ISplitMongoCollection<SelfUpdateHistoryDoc> {
    if (!this.selfUpdateHistoryCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.selfUpdateHistoryCol);
  }

  deploymentRunsCollection(): ISplitMongoCollection<DeploymentRunDoc> {
    if (!this.deploymentRunsCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.deploymentRunsCol);
  }

  deploymentVersionsCollection(): ISplitMongoCollection<DeploymentVersionDoc> {
    if (!this.deploymentVersionsCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.deploymentVersionsCol);
  }

  webhookDeliveriesCollection(): ISplitMongoCollection<WebhookDeliveryDoc> {
    if (!this.webhookDeliveriesCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.webhookDeliveriesCol);
  }

  activityLogsCollection(): ISplitMongoCollection<ActivityLogDoc> {
    if (!this.activityLogsCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.activityLogsCol);
  }

  acceptanceTasksCollection(): ISplitMongoCollection<AcceptanceTaskDoc> {
    if (!this.acceptanceTasksCol) throw new Error('MongoSplitHandle not connected');
    return this.adaptCollection(this.acceptanceTasksCol);
  }

  /** 把 mongo Collection 适配到我们的最小接口。 */
  private adaptCollection<T extends { _id: string }>(
    col: Collection<T>,
  ): ISplitMongoCollection<T> {
    return {
      async findOne(filter, options) {
        const doc = await col.findOne(filter as never, options);
        return (doc as T) ?? null;
      },
      find(filter) {
        const cursor = col.find((filter as never) || {});
        return {
          async toArray() {
            return (await mongoReadMeter.read(col.collectionName, cursor)) as unknown as T[];
          },
        };
      },
      async replaceOne(filter, doc, options) {
        await col.replaceOne(filter as never, doc as never, options);
      },
      async deleteOne(filter) {
        await col.deleteOne(filter as never);
      },
      async bulkWrite(operations, options) {
        await col.bulkWrite(operations as never, options);
      },
      async countDocuments(filter) {
        return await col.countDocuments((filter as never) || {});
      },
      async createIndex(spec, options) {
        return await col.createIndex(spec as never, options as never);
      },
    };
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.db = null;
      this.globalCol = null;
      this.projectsCol = null;
      this.branchesCol = null;
      this.selfUpdateHistoryCol = null;
      this.deploymentRunsCol = null;
      this.deploymentVersionsCol = null;
      this.webhookDeliveriesCol = null;
      this.activityLogsCol = null;
      this.acceptanceTasksCol = null;
    }
  }

  async ping(): Promise<boolean> {
    try {
      if (!this.db) return false;
      await this.db.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }
}
