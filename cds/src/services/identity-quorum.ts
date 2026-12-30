import { createHash } from 'node:crypto';
import { MongoClient } from 'mongodb';
import type { BranchEntry, CdsState, Project } from '../types.js';
import type { ClusterIdentityConfig } from './cluster-identity.js';
import { StateService } from './state.js';

export type Authority = Extract<ClusterIdentityConfig, { role: 'authority' }>;
export type AuthoritySeal = {
  _id: string;
  origin: string;
  membership: string;
  signingKeyId: string;
  enabled: boolean;
  stateDatabase: string;
};
export type IdentityView = { state: StateService };

// Enrollment is an operator write, never a side effect of starting a replica.
export function membershipDigest(config: Authority): string {
  const { clusterId, nodeId, version, role } = config;
  const members = config.members.map(({ nodeId, url, tokenHash, projects }) =>
    ({ nodeId, url, tokenHash, projects: Object.entries(projects).sort(([a], [b]) => a.localeCompare(b, 'en')) }))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId, 'en'));
  return createHash('sha256').update(JSON.stringify({ version, role, clusterId, nodeId, members })).digest('hex');
}
export function assertSeal(doc: AuthoritySeal | null, authority: Authority, origin: string, stateDatabase: string): asserts doc is AuthoritySeal {
  if (!doc || doc.enabled !== true || doc._id !== authority.clusterId || doc.origin !== origin
      || doc.membership !== membershipDigest(authority) || !doc.signingKeyId || doc.stateDatabase !== stateDatabase) {
    throw new Error('identity_replica_unenrolled');
  }
}

export function checkTopology(hello: { setName?: string; isWritablePrimary?: boolean; hosts?: string[]; arbiters?: string[] }, set: string) {
  if (!set || hello.setName !== set || !hello.isWritablePrimary || new Set(hello.hosts).size < 3 || hello.arbiters?.length) {
    throw new Error('identity_replica_no_quorum');
  }
}

// Do not load customEnv, build commands or logs into the identity service.
export const identityProjectProjection = fields('doc', [
  'id', 'name', 'aliasName', 'slug', 'kind', 'previewAddresses', 'githubRepoFullName', 'gitRepoUrl',
  'agentKeys', 'agentKeyCollaboration', 'inheritGlobalEnv', 'mirror', 'hostedSso', 'productionHostedSso',
]);
const branchFields = ['id', 'projectId', 'branch', 'slug', 'previewSlug', 'subdomainAliases', 'customDomains',
  'archive', 'deleting', 'mirror', 'hostedSso', 'githubPrNumber', 'status', 'excludedProjectProfileIds',
  'extraProfiles.id', 'extraProfiles.projectId', 'extraProfiles.subdomain', 'extraProfiles.readinessProbe.path'];
const globalFields = ['globalAgentKeys', 'principals', 'userCredentials', 'projectGrants', 'humanAccessRecovery', 'cdsConnections',
  'buildProfiles.id', 'buildProfiles.projectId', 'buildProfiles.subdomain', 'buildProfiles.readinessProbe.path'];
function fields(prefix: string, paths: string[]) {
  return Object.fromEntries(paths.map(p => [prefix + '.' + p, 1]));
}

// releaseTargets is keyed by target ID. Project each value inside MongoDB so
// credentials, commands and deployment settings never enter the replica.
const identityGlobalProjection = {
  ...fields('state', globalFields),
  'state.releaseTargets': { $arrayToObject: { $map: {
    input: { $objectToArray: { $ifNull: ['$state.releaseTargets', {}] } },
    as: 'target',
    in: { k: '$$target.k', v: {
      projectId: '$$target.v.projectId', isEnabled: '$$target.v.isEnabled',
      isCanonical: '$$target.v.isCanonical', environment: '$$target.v.environment',
      lifecycle: '$$target.v.lifecycle', ssh: { healthcheckUrl: '$$target.v.ssh.healthcheckUrl' },
    } },
  } } },
};

export class IdentityQuorum {
  private connected?: MongoClient;
  constructor(private readonly uri: string, private readonly database: string, private readonly replicaSet: string,
    private readonly stateDatabase = database) {
    if (!replicaSet || !database || !stateDatabase || !uri) throw new Error('identity_replica_config_required');
  }

  get client(): MongoClient {
    if (!this.connected) throw new Error('identity_replica_not_connected');
    return this.connected;
  }

  async close() {
    const client = this.connected;
    this.connected = undefined;
    await client?.close();
  }

  // Offline provisioning with a separate operator role. Never upsert over
  // an existing registration, especially one that was explicitly disabled.
  async enroll(authority: Authority, origin: string, signingKeyId: string): Promise<void> {
    const db = await this.connect();
    if (!signingKeyId || !await db.collection<{ _id: string }>('cds_oidc_artifacts').findOne(
      { _id: 'signing-material', 'key.jwk.kid': signingKeyId }, { projection: { _id: 1 } })) {
      throw new Error('identity_replica_issuer_mismatch');
    }
    const state = this.client.db(this.stateDatabase);
    const global = await state.collection<{ _id: string }>('cds_global_state').findOne(
      { _id: 'global', state: { $type: 'object' } }, { projection: { _id: 1 } });
    const mapped = new Set(authority.members.flatMap(member => Object.keys(member.projects)));
    if (!global || !mapped.size || await state.collection<{ _id: string }>('cds_projects')
      .countDocuments({ _id: { $in: [...mapped] } }) !== mapped.size) throw new Error('identity_replica_uninitialized');
    await db.collection<AuthoritySeal>('cds_identity_authorities').insertOne({
      _id: authority.clusterId, origin, stateDatabase: this.stateDatabase, signingKeyId,
      enabled: true, membership: membershipDigest(authority),
    });
  }

  async read(authority: Authority, origin: string, includeState = true): Promise<IdentityView> {
    const auth = this.client.db(this.database);
    const db = this.client.db(this.stateDatabase);
    checkTopology(await auth.command({ hello: 1 }), this.replicaSet);
    const session = this.client.startSession({ causalConsistency: true });
    try {
      // A minority partition can still answer ping and majority reads of an old snapshot.
      // A linearizable point read must confirm a current primary for *this* decision.
      const seal = await auth.collection<AuthoritySeal>('cds_identity_authorities').findOne(
        { _id: authority.clusterId }, { session, readConcern: { level: 'linearizable' }, maxTimeMS: 2000 });
      assertSeal(seal, authority, origin, this.stateDatabase);
      const key = await auth.collection<{ _id: string }>('cds_oidc_artifacts').findOne(
        { _id: 'signing-material', 'key.jwk.kid': seal.signingKeyId }, { session, projection: { _id: 1 }, maxTimeMS: 2000 });
      if (!key) throw new Error('identity_replica_issuer_mismatch');
      if (!includeState) return { state: StateService.identityView({}) };

      // A grant, the corresponding principal and the project must come from one snapshot.
      session.startTransaction({ readConcern: { level: 'snapshot' }, readPreference: 'primary' });
      const global = await db.collection<{ _id: string; state: Partial<CdsState> }>('cds_global_state').findOne(
        { _id: 'global', state: { $type: 'object' } }, { projection: identityGlobalProjection, session, maxTimeMS: 2000 });
      if (!global?.state) throw new Error('identity_replica_uninitialized');
      const projects = await db.collection<{ doc: Project }>('cds_projects').find({},
        { session, projection: identityProjectProjection, maxTimeMS: 2000 }).toArray();
      const branches = await db.collection<{ doc: BranchEntry }>('cds_branches').find({},
        { session, projection: fields('doc', branchFields), maxTimeMS: 2000 }).toArray();
      await session.commitTransaction();
      const state = StateService.identityView({ ...global.state, projects: projects.map(p => p.doc),
        branches: Object.fromEntries(branches.map(({ doc }) => [doc.id, doc])) });
      return { state };
    } finally {
      await session.endSession();
    }
  }

  async connect() {
    const client = this.connected ?? new MongoClient(this.uri, {
      replicaSet: this.replicaSet, readPreference: 'primary', readConcern: { level: 'majority' },
      writeConcern: { w: 'majority', j: true, wtimeoutMS: 4000 },
      serverSelectionTimeoutMS: 2600, connectTimeoutMS: 2200, socketTimeoutMS: 6000,
      maxPoolSize: 24, retryWrites: true, heartbeatFrequencyMS: 1500,
    });
    try {
      if (client.options.directConnection || client.options.loadBalanced) throw new Error('identity_replica_topology');
      await client.connect();
      const db = client.db(this.database);
      checkTopology(await db.command({ hello: 1 }), this.replicaSet);
      this.connected = client;
      return db;
    } catch (error) {
      this.connected = undefined;
      await client.close().catch(() => {});
      throw error;
    }
  }
}
