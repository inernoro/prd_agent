import { mongoReadMeter } from '../../services/mongo-read-meter.js';
/**
 * RealAuthMongoHandle — the production MongoDB driver wrapper for
 * the auth store (FU-02). Mirrors the pattern used by
 * `state-store/mongo-handle.ts` but exposes three typed collections
 * (users, sessions, workspaces) instead of one.
 *
 * Kept in its own file so `mongo-store.ts` unit tests can mock
 * `IAuthMongoHandle` without pulling in the real `mongodb` driver.
 */

import { MongoClient, type Db, type Collection } from 'mongodb';
import type { CdsUser, CdsSession, CdsWorkspace, CdsWorkspaceMember, CdsWorkspaceInvite, UserActivityRecord } from '../../domain/auth.js';
import type { CdsPasskey } from '../../domain/passkey.js';
import type { AccountActionRequest } from '../../domain/account-actions.js';
import type { OidcArtifact } from './oidc-store.js';

// ── Collection interface ──────────────────────────────────────────────────────

/**
 * Minimal MongoDB collection surface we need. Keeping the interface
 * small makes unit testing easy — tests mock this, not the real driver.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface IAuthCollection<T = any> {
  findOne(filter: Record<string, unknown>): Promise<T | null>;
  find(
    filter: Record<string, unknown>,
    options?: { sort?: Record<string, 1 | -1>; limit?: number; skip?: number },
  ): Promise<T[]>;
  insertOne(doc: T): Promise<void>;
  /**
   * Replace the first document matching filter with doc.
   * `upsert: true` inserts when no match exists.
   */
  replaceOne(
    filter: Record<string, unknown>,
    doc: T,
    options?: { upsert?: boolean },
  ): Promise<void>;
  /** Update specific fields on the first matching document. */
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<void>;
  updateOneMatched?(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<boolean>;
  deleteOne(filter: Record<string, unknown>): Promise<void>;
  /** Delete all matching documents; returns the count deleted. */
  deleteMany(filter: Record<string, unknown>): Promise<number>;
  countDocuments(filter?: Record<string, unknown>): Promise<number>;
}

// ── Handle interface ──────────────────────────────────────────────────────────

export interface IAuthMongoHandle {
  /** Connect to the server and prepare collections. */
  connect(): Promise<void>;
  usersCollection(): IAuthCollection<CdsUser>;
  sessionsCollection(): IAuthCollection<CdsSession>;
  workspacesCollection(): IAuthCollection<CdsWorkspace>;
  /** P5: workspace membership records. */
  membersCollection(): IAuthCollection<CdsWorkspaceMember>;
  /** P5: workspace invite records. */
  invitesCollection(): IAuthCollection<CdsWorkspaceInvite>;
  /** User activity / trace log records. */
  activityCollection(): IAuthCollection<UserActivityRecord>;
  accountActionsCollection?(): IAuthCollection<AccountActionRequest>;
  ensureExternalIdentityIndexes?(): Promise<void>;
  passkeysCollection?(): Collection<CdsPasskey & { _id: string }>;
  oidcCollection?(): Collection<OidcArtifact>;
  /** Graceful shutdown — waits for any pending ops. */
  close(): Promise<void>;
  /** Health probe used by the Settings panel. */
  ping(): Promise<boolean>;
}

// ── Options ───────────────────────────────────────────────────────────────────

export interface AuthMongoHandleOptions {
  /** e.g. 'mongodb://localhost:27017' */
  uri: string;
  /** Database name. Defaults to 'cds_auth_db'. */
  databaseName?: string;
  /**
   * Max time the initial connect can take before throwing.
   * Keep short so startup fails fast when mongo is unreachable.
   */
  connectTimeoutMs?: number;
}

// ── Adapter ───────────────────────────────────────────────────────────────────

/**
 * Adapt a typed `mongodb.Collection<TDoc>` to `IAuthCollection<TEntity>`.
 * MongoDB stores a `_id` field; we map `entity.id` → `_id` so queries
 * against `id` behave consistently with in-memory store semantics.
 *
 * Mapping strategy:
 *   - insertOne: stores doc as-is (the entity's `id` field is also used
 *     as `_id` to enable fast by-id lookups).
 *   - replaceOne/updateOne/deleteOne: filters by arbitrary fields.
 *   - findOne/find: strips the mongo `_id` field from results so callers
 *     receive plain entity objects.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function adaptCollection<TEntity>(col: Collection<any>): IAuthCollection<TEntity> {
  function stripId(doc: Record<string, unknown>): TEntity {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _id, ...rest } = doc;
    return rest as TEntity;
  }

  return {
    async findOne(filter) {
      const doc = await col.findOne(filter);
      return doc ? stripId(doc as Record<string, unknown>) : null;
    },

    async find(filter, options) {
      let cursor = col.find(filter);
      if (options?.sort) cursor = cursor.sort(options.sort);
      if (typeof options?.skip === 'number') cursor = cursor.skip(options.skip);
      if (typeof options?.limit === 'number') cursor = cursor.limit(options.limit);
      const docs = await mongoReadMeter.read('account-reads', cursor);
      return docs.map((d) => stripId(d as Record<string, unknown>));
    },

    async insertOne(entity) {
      // Use the entity's `id` (or `token` for sessions) as mongo `_id`
      // so we get O(1) point lookups for the most common access patterns.
      const e = entity as { id?: string; token?: string };
      const docId: string = e.id ?? e.token ?? Math.random().toString(36).slice(2);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await col.insertOne({ _id: docId as any, ...entity });
    },

    async replaceOne(filter, entity, options) {
      const e = entity as { id?: string; token?: string };
      const docId = e.id ?? e.token;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const doc: any = docId ? { _id: docId, ...entity } : { ...entity };
      await col.replaceOne(filter, doc, options);
    },

    async updateOne(filter, update) {
      await col.updateOne(filter, update);
    },

    async updateOneMatched(filter, update) {
      const result = await col.updateOne(filter, update);
      return result.matchedCount === 1;
    },

    async deleteOne(filter) {
      await col.deleteOne(filter);
    },

    async deleteMany(filter) {
      const result = await col.deleteMany(filter);
      return result.deletedCount ?? 0;
    },

    async countDocuments(filter) {
      return col.countDocuments(filter ?? {});
    },
  };
}

// ── Real implementation ───────────────────────────────────────────────────────

export class RealAuthMongoHandle implements IAuthMongoHandle {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private identityIndexes?: Promise<void>;

  private readonly uri: string;
  private readonly databaseName: string;
  private readonly connectTimeoutMs: number;

  /** The identity service shares the verified replica-set client and its write concern. */
  static fromConnectedDatabase(db: Db): RealAuthMongoHandle {
    const handle = new RealAuthMongoHandle({ uri: '', databaseName: db.databaseName });
    handle.db = db;
    return handle;
  }

  constructor(opts: AuthMongoHandleOptions) {
    this.uri = opts.uri;
    this.databaseName = opts.databaseName ?? 'cds_auth_db';
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
  }

  async connect(): Promise<void> {
    if (this.db) return;
    // 失败必须复位（Codex PR #1275 七轮 P2，与状态库两个 handle 同一个坑）：
    // 先赋值再 await connect()，一旦连接失败，client 已挂在实例上而 db 为空 ——
    // 下一次 connect() 被 `if (this.client) return` 直接短路，之后每次取集合都抛
    // 「AuthMongoHandle not connected」。启动期退避重试因此在同一个半死 handle 上打转。
    const client = new MongoClient(this.uri, {
      serverSelectionTimeoutMS: this.connectTimeoutMs,
      connectTimeoutMS: this.connectTimeoutMs,
    });
    try {
      await client.connect();
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    this.client = client;
    this.db = this.client.db(this.databaseName);
  }

  private requireDb(): Db {
    if (!this.db) throw new Error('AuthMongoHandle not connected — call connect() first');
    return this.db;
  }

  usersCollection(): IAuthCollection<CdsUser> {
    return adaptCollection<CdsUser>(
      this.requireDb().collection<Record<string, unknown>>('cds_users'),
    );
  }

  sessionsCollection(): IAuthCollection<CdsSession> {
    return adaptCollection<CdsSession>(
      this.requireDb().collection<Record<string, unknown>>('cds_sessions'),
    );
  }

  workspacesCollection(): IAuthCollection<CdsWorkspace> {
    return adaptCollection<CdsWorkspace>(
      this.requireDb().collection<Record<string, unknown>>('cds_workspaces'),
    );
  }

  membersCollection(): IAuthCollection<CdsWorkspaceMember> {
    return adaptCollection<CdsWorkspaceMember>(
      this.requireDb().collection<Record<string, unknown>>('cds_workspace_members'),
    );
  }

  invitesCollection(): IAuthCollection<CdsWorkspaceInvite> {
    return adaptCollection<CdsWorkspaceInvite>(
      this.requireDb().collection<Record<string, unknown>>('cds_workspace_invites'),
    );
  }

  activityCollection(): IAuthCollection<UserActivityRecord> {
    return adaptCollection<UserActivityRecord>(
      this.requireDb().collection<Record<string, unknown>>('cds_user_activity'),
    );
  }

  accountActionsCollection(): IAuthCollection<AccountActionRequest> {
    return adaptCollection<AccountActionRequest>(this.requireDb().collection('cds_account_actions'));
  }

  ensureExternalIdentityIndexes(): Promise<void> {
    if (!this.identityIndexes) {
      this.identityIndexes = (async () => {
        const users = this.requireDb().collection('cds_users');
        const indexes = await users.listIndexes().toArray().catch(error => {
          if ((error as { code?: number }).code === 26) return [];
          throw error;
        });
        if (!indexes.some(index => index.unique && Object.keys(index.key).length === 1 && index.key.githubId === 1 &&
          (!index.partialFilterExpression || index.name === 'cds_linked_github_id'))) {
          await users.createIndex({ githubId: 1 }, {
            name: 'cds_linked_github_id', unique: true, partialFilterExpression: { githubId: { $gt: 0 } },
          });
        }
        await users.createIndex({ googleSubject: 1 }, { name: 'cds_linked_google_sub', sparse: true, unique: true });
      })().catch(error => { this.identityIndexes = undefined; throw error; });
    }
    return this.identityIndexes;
  }

  passkeysCollection(): Collection<CdsPasskey & { _id: string }> {
    return this.requireDb().collection('cds_passkeys');
  }

  oidcCollection(): Collection<OidcArtifact> {
    return this.requireDb().collection('cds_oidc_artifacts');
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.db = null;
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
