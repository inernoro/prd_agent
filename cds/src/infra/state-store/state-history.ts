import { createHash } from 'node:crypto';
import { recordMainThreadBreakdown } from '../../services/main-thread-diagnostics.js';
import { publicDataMigration } from '../../services/secure-database-cli.js';
import type { AccessRequest, CdsState, DataMigration, DeviceBinding, IdentityConnection, Project, UserCredential } from '../../types.js';
import type { ISplitMongoCollection } from './mongo-split-store.js';

const projectFields = ['envChangeLog', 'previewAddressAudit', 'identityHistory'] as const satisfies readonly (keyof Project)[];
const globalFields = [
  'globalEnvironmentChangeLog', 'configSnapshots', 'dataMigrations', 'dbLedger', 'destructiveOps',
  'codeReviewTasks', 'acceptanceReports', 'taskAccessRequests', 'deviceBindings', 'agentRequestHistory', 'indexApplyAudits', 'mcpMonitorAudits',
  'resourceCloneTasks', 'infraMaintenanceJobs', 'legacyDataCases', 'pendingImports', 'peerPairingCodes',
] as const satisfies readonly (keyof CdsState)[];
const registers = ['releaseBatches', 'releasePreflights'] as const satisfies readonly (keyof CdsState)[];
const ledgers = ['releaseRuns', 'releaseRunOverflow', 'scheduledJobRuns'] as const;
type Field = typeof projectFields[number] | typeof globalFields[number] | typeof registers[number]
  | typeof ledgers[number] | 'migrationAuth';
const privateFields = new Set<Field>(['migrationAuth', 'pendingImports', 'peerPairingCodes']);
const maps = new Set<Field>([...registers, 'releaseRuns', 'releaseRunOverflow']);
type MigrationAuth = Pick<DataMigration, 'id' | 'source' | 'target' | 'credentialsEncrypted'> & { index: number };
type Stored = {
  historyV1?: Partial<Record<Field, string>>;
};

// JSON lines allow decoding one record at a time. Each document carries <= 256 Ki
// UTF-16 units (<= 768 KiB of UTF-8), even for a single large rollback snapshot.
// Bounded index pages preserve order and duplicate occurrences. Only their root
// digest is in the current document, regardless of the number of records.
const PAGE = 256 * 1024;
const FANOUT = 1024;
const BATCH = 16;
export type HistoryPart = { _id: string; kind: 'page' | 'index' | 'seed'; body: string };
type Parts = Map<string, HistoryPart>;
export interface HistoryPlan {
  owner: string;
  parts: Parts;
  auth: Parts;
  pages: Map<Field, HistoryPart[]>;
}

function part(owner: string, field: Field, kind: HistoryPart['kind'], body: string): HistoryPart {
  const _id = createHash('sha256').update(JSON.stringify([owner, field, kind])).update(body).digest('hex');
  return { _id, kind, body };
}

// Keep the current identity projection intact. Only copy the device-specific
// allowlist into pages, never the registration or a pending credential.
function detachDevices(state: CdsState) {
  if (state.deviceBindings !== undefined) throw invalid();
  const bindings: DeviceBinding[] = [];
  if (state.identityConnections) state.identityConnections = state.identityConnections.map((row: IdentityConnection, index) => {
    const { deviceLabel, extendDevice, projectCollaboration, requireProjectId, ...base } = row;
    if (deviceLabel || extendDevice || projectCollaboration || requireProjectId) {
      bindings.push({ kind: 'identityConnections', index, id: base.id, deviceLabel, projectCollaboration, requireProjectId,
        extendDevice: extendDevice && { credentialId: extendDevice.credentialId, keyId: extendDevice.keyId } });
    }
    return base;
  });
  if (state.accessRequests) state.accessRequests = state.accessRequests.map((row: AccessRequest, index) => {
    const { deviceLabel, sourceCredentialId, ...base } = row;
    if (deviceLabel || sourceCredentialId) bindings.push({ kind: 'accessRequests', index, id: base.id, deviceLabel, sourceCredentialId });
    return base;
  });
  if (state.userCredentials) state.userCredentials = state.userCredentials.map((row: UserCredential, index) => {
    const { projectCollaboration, ...base } = row;
    if (projectCollaboration) bindings.push({ kind: 'userCredentials', index, id: base.id, projectCollaboration });
    return base;
  });
  if (bindings.length) state.deviceBindings = bindings;
}

function restoreDevices(state: CdsState) {
  const seen = new Set<string>();
  for (const item of state.deviceBindings ?? []) {
    if (!item || !Number.isSafeInteger(item.index) || item.index < 0 ||
        !['identityConnections', 'accessRequests', 'userCredentials'].includes(item.kind)) throw invalid();
    const row = state[item.kind]?.[item.index];
    const ref = item.kind + ':' + item.index;
    if (!row || !item.id || row.id !== item.id || seen.has(ref)) throw invalid();
    seen.add(ref);
    if (item.kind !== 'userCredentials' && item.deviceLabel) Object.assign(row, { deviceLabel: item.deviceLabel });
    if (item.kind === 'accessRequests' && item.sourceCredentialId) Object.assign(row, { sourceCredentialId: item.sourceCredentialId });
    if (item.kind !== 'accessRequests' && item.projectCollaboration === true) Object.assign(row, { projectCollaboration: true });
    if (item.kind === 'identityConnections' && item.requireProjectId === true) Object.assign(row, { requireProjectId: true });
    if (item.kind === 'identityConnections' && item.extendDevice) {
      const { credentialId, keyId } = item.extendDevice;
      if (!credentialId || !keyId) throw invalid();
      Object.assign(row, { extendDevice: { credentialId, keyId } });
    }
  }
  delete state.deviceBindings;
}

function* detachAuth(rows: DataMigration[], auth: MigrationAuth[]) {
  for (const [index, row] of rows.entries()) {
    const { id, source, target, credentialsEncrypted } = row;
    if (!credentialsEncrypted && !source?.password && !target?.password &&
      !source?.sshTunnel?.password && !target?.sshTunnel?.password) {
      yield row;
      continue;
    }
    // Keep legacy credentials awaiting sealing and active sealed credentials
    // in the private current collection only. Redact old output before copying.
    auth.push({ index, id, source, target, credentialsEncrypted });
    yield publicDataMigration(row);
  }
}

function encode(plan: HistoryPlan, field: Field, rows: Iterable<unknown>, previous?: HistoryPart[], serialized = false) {
  // field 只来自固定的字段表。私有字段合并计时，不记录内容、长度、所有者或记录数。
  const started = performance.now();
  const restricted = privateFields.has(field);
  const parts = restricted ? plan.auth : plan.parts;
  const pages: HistoryPart[] = [];
  plan.pages.set(field, pages);
  let body = '';
  const flush = () => {
    const old = previous?.[pages.length];
    const page = old?.body === body ? old : part(plan.owner, field, 'page', body);
    parts.set(page._id, page);
    pages.push(page);
    body = '';
  };
  for (const row of rows) {
    const line = (serialized ? row as string : JSON.stringify(row ?? null)) + '\n';
    let pos = 0;
    while (pos < line.length) {
      let end = Math.min(line.length, pos + PAGE - body.length);
      if (/[\uD800-\uDBFF]/.test(line[end - 1])) end--;
      body += line.slice(pos, end);
      pos = end;
      if (pos < line.length || body.length === PAGE) flush();
    }
  }
  const section = 'state.history.' + (restricted ? 'private' : field);
  // A single unfinished ledger page stays in the existing inline window.
  if (serialized && !pages.length) {
    plan.pages.delete(field);
    recordMainThreadBreakdown(section, performance.now() - started);
    return undefined;
  }
  if (body) flush();
  const root = indexPages(plan, field, pages, parts);
  recordMainThreadBreakdown(section, performance.now() - started);
  return root;
}

function indexPages(plan: HistoryPlan, field: Field, pages: HistoryPart[], parts: Parts) {
  let ids = pages.map(page => page._id);
  do {
    const next: string[] = [];
    for (let i = 0; i < Math.max(ids.length, 1); i += FANOUT) {
      const index = part(plan.owner, field, 'index', JSON.stringify(ids.slice(i, i + FANOUT)));
      parts.set(index._id, index);
      next.push(index._id);
    }
    ids = next;
  } while (ids.length > 1);
  return ids[0];
}

export class HistoryIntegrityError extends Error {}
function invalid() { return new HistoryIntegrityError('Incomplete or inconsistent CDS history'); }

type ReadParts = (ids: string[]) => Promise<Parts>;

function readFrom(collection: ISplitMongoCollection<HistoryPart>): ReadParts {
  return async ids => {
    const docs = await collection.find({ _id: { $in: ids } }).toArray();
    return new Map(docs.map(doc => [doc._id, doc]));
  };
}

/**
 * Independent roots and short histories usually ask for one part at a time.
 * Combine independent requests up to the existing page limit before issuing
 * one query. A transport failure rejects all waiting reads, never an empty map.
 */
function batchPartReads(read: ReadParts): ReadParts {
  let open: { keys: string[]; result: Promise<Parts> } | undefined;
  let previous: Promise<unknown> = Promise.resolve();
  return ids => {
    if (!open || open.keys.length + ids.length > BATCH) {
      const keys: string[] = [];
      const result = previous.then(() => {
        if (open?.keys === keys) open = undefined;
        return read(keys);
      });
      open = { keys, result };
      previous = result;
    }
    open.keys.push(...ids);
    return open.result;
  };
}

async function* readPages(read: ReadParts, plan: HistoryPlan, field: Field,
  ids: string[], depth = 0): AsyncGenerator<string> {
  if (depth > 6 || ids.length > FANOUT || !ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) throw invalid();
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const byId = await read(batch);
    for (const id of batch) {
      const doc = byId.get(id);
      if (!doc || typeof doc.body !== 'string' || part(plan.owner, field, doc.kind, doc.body)._id !== id) throw invalid();
      (privateFields.has(field) ? plan.auth : plan.parts).set(id, doc);
      if (doc.kind === 'index') {
        const children = JSON.parse(doc.body);
        if (!Array.isArray(children)) throw invalid();
        yield* readPages(read, plan, field, children, depth + 1);
      } else if (depth && doc.kind === 'page') {
        plan.pages.get(field)!.push(doc);
        yield doc.body;
      } else throw invalid();
    }
  }
}

function makePlan(projectId?: string): HistoryPlan {
  return { owner: projectId === undefined ? 'global' : 'project/' + projectId,
    parts: new Map(), auth: new Map(), pages: new Map() };
}

/** Single CDS writer per namespace. The owner document is the commit point. */
export class StateHistory {
  private readonly confirmed = new Map<string, HistoryPlan>();
  // A staged page may have reached Mongo even when a bulk acknowledgement
  // was lost. Keep only ids until the next owner commit proves what is live.
  private readonly attempted = new Map<string, { parts: Set<string>; auth: Set<string> }>();
  private candidates(owner: string) {
    let ids = this.attempted.get(owner);
    if (!ids) this.attempted.set(owner, ids = { parts: new Set(), auth: new Set() });
    return ids;
  }

  needsCleanup(owner: string) { return this.attempted.has(owner); }

  constructor(private readonly history: ISplitMongoCollection<HistoryPart>,
    private readonly currentAuth: ISplitMongoCollection<HistoryPart>,
    private readonly onCleanup: (owner: string, failed: boolean) => void) {}

  project<T extends Project | CdsState>(input: T, projectId?: string, reuseUnchangedHistory = false) {
    const value = { ...input };
    if (projectId === undefined) detachDevices(value as CdsState);
    const stored = value as Stored & Partial<Record<Field, unknown>>;
    delete stored.historyV1;
    const plan = makePlan(projectId);
    const previous = this.confirmed.get(plan.owner);
    const write = (field: Field, rows: Iterable<unknown>) => {
      const pages = previous?.pages.get(field);
      // 只复用本进程已确认且本批明确未写入的历史分片。不能按可变数组引用判断。
      // 每次仍重建索引并列出全部有效分片，清理阶段不会误删前一版仍在用的内容。
      if (reuseUnchangedHistory && pages && projectId === undefined
        && (field === 'acceptanceReports' || field === 'codeReviewTasks' || field === 'configSnapshots')) {
        const start = performance.now();
        plan.pages.set(field, pages);
        for (const page of pages) plan.parts.set(page._id, page);
        (stored.historyV1 ??= {})[field] = indexPages(plan, field, pages, plan.parts);
        recordMainThreadBreakdown('state.history.reuse.' + field, performance.now() - start);
      } else {
        (stored.historyV1 ??= {})[field] = encode(plan, field, rows, pages);
      }
    };
    for (const field of projectId === undefined ? globalFields : projectFields) {
      const rows = stored[field];
      if (rows === undefined) continue;
      if (!Array.isArray(rows)) throw invalid();
      const auth: MigrationAuth[] = [];
      write(field, field === 'dataMigrations' ? detachAuth(rows, auth) : rows);
      if (auth.length) write('migrationAuth', auth);
      delete stored[field];
    }
    if (projectId === undefined) {
      for (const field of registers) {
        const rows = stored[field];
        if (rows === undefined) continue;
        if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw invalid();
        write(field, Object.entries(rows));
        delete stored[field];
      }
    }
    return { value, plan };
  }

  // Keep existing release window retention and read-back semantics. Reuse the
  // serialized ledger already emitted by the projection, with one inline page
  // of space per ledger. No BSON sizing, re-encoding or storage query.
  finishLedgers(rest: object, fields: Map<string, string | undefined>, plan: HistoryPlan) {
    const stored = rest as Stored & Partial<Record<Field, unknown>>;
    for (const field of ledgers) {
      const json = fields.get(field);
      if (!json) continue;
      const root = encode(plan, field, [json], this.confirmed.get(plan.owner)?.pages.get(field), true);
      if (!root) continue;
      const refs = stored.historyV1 ??= {};
      refs[field] = root;
      delete stored[field];
      fields.delete(field);
      fields.set('historyV1', JSON.stringify(refs));
    }
  }

  async checkImport() {
    if (await this.history.findOne({ _id: 'initial-import' })) {
      throw new Error('Incomplete initial CDS import. Verify the source and restore a clean target before retrying.');
    }
  }

  async initialImport(checkEmpty: () => Promise<boolean>, write: () => Promise<void>) {
    const filter = { _id: 'initial-import' };
    // A unique insert also excludes a second writer that saw the same empty DB.
    await this.history.bulkWrite([{ insertOne: { document: { ...filter, kind: 'seed', body: '' } } }]);
    if (!await checkEmpty()) {
      await this.history.deleteOne(filter);
      throw new Error('Initial CDS import target changed');
    }
    await write();
    await this.history.deleteOne(filter);
  }

  async prepare(plan: HistoryPlan) {
    const previous = this.confirmed.get(plan.owner);
    for (const [key, collection] of [['parts', this.history], ['auth', this.currentAuth]] as const) {
      const updates = [...plan[key].values()].filter(item => !previous?.[key].has(item._id));
      for (let i = 0; i < updates.length; i += BATCH) {
        const batch = updates.slice(i, i + BATCH);
        const attempted = this.candidates(plan.owner)[key];
        for (const item of batch) attempted.add(item._id);
        await collection.bulkWrite(batch.map(replacement => ({
          replaceOne: { filter: { _id: replacement._id }, replacement, upsert: true },
        })));
      }
    }
  }

  // Only retire an acknowledged predecessor. Never collect on ambiguous writes.
  // Orphans after a crash require a separate offline audit.
  async committed(plan: HistoryPlan) {
    const old = this.confirmed.get(plan.owner);
    if (plan.parts.size || plan.auth.size) this.confirmed.set(plan.owner, plan);
    else this.confirmed.delete(plan.owner);
    if (!old && !this.attempted.has(plan.owner)) return;
    const candidates = this.candidates(plan.owner);
    for (const [key, collection] of [['auth', this.currentAuth], ['parts', this.history]] as const) {
      const pending = candidates[key];
      if (old) for (const id of old[key].keys()) pending.add(id);
      for (const id of plan[key].keys()) pending.delete(id);
      const stale = [...pending];
      for (let i = 0; i < stale.length; i += BATCH) {
        const batch = stale.slice(i, i + BATCH);
        try {
          await collection.bulkWrite(batch.map(_id => ({ deleteOne: { filter: { _id } } })));
          for (const id of batch) pending.delete(id);
        } catch {
          console.warn('[state] retired history cleanup pending');
          break;
        }
      }
    }
    const deferred = !!(candidates.auth.size || candidates.parts.size);
    if (!deferred) this.attempted.delete(plan.owner);
    this.onCleanup(plan.owner, deferred);
  }

  removed(id: string) { return this.committed(makePlan(id)); }

  // A quarantined project may expose current settings, never internal pointers.
  hideReferences(stored: object) { delete (stored as Stored).historyV1; }

  async reopenProjects(projects: Project[], quarantine: (project: Project) => void) {
    const read = batchPartReads(readFrom(this.history));
    for (let i = 0; i < projects.length; i += BATCH) {
      const owners = projects.slice(i, i + BATCH);
      const results = await Promise.allSettled(owners.map(p => this.reopen(p, p.id, read)));
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') return;
        if (!(result.reason instanceof HistoryIntegrityError)) throw result.reason;
        quarantine(owners[index]);
      });
    }
  }

  async reopen(input: object, projectId?: string, readProjectParts?: ReadParts) {
    const stored = input as Stored & Partial<Record<Field, unknown>>;
    const plan = makePlan(projectId);
    const allowed: readonly Field[] = projectId === undefined ? [...globalFields, ...registers, ...ledgers, 'migrationAuth'] : projectFields;
    const refs = stored.historyV1;
    if (refs === undefined) return;
    if (!refs || typeof refs !== 'object' || !Object.keys(refs).length) throw invalid();
    const result: Partial<Record<Field, unknown[]>> = {};
    const fields = Object.keys(refs) as Field[];
    for (const field of fields) {
      if (!allowed.includes(field)) throw invalid();
      // Keep the old empty-default compatibility without hiding conflicting inline data.
      if (field !== 'migrationAuth') {
        const inline = stored[field];
        if (inline !== undefined) {
          const empty = maps.has(field)
            ? inline && typeof inline === 'object' && !Array.isArray(inline) && !Object.keys(inline).length
            : Array.isArray(inline) && !inline.length;
          if (!empty) throw invalid();
        }
      }
      plan.pages.set(field, []);
      result[field] = [];
    }
    const restoreField = async (field: Field, read: ReadParts) => {
      const rows = result[field]!;
      let partial = '';
      for await (const page of readPages(read, plan, field, [refs[field]!])) {
        const lines = page.split('\n');
        lines[0] = partial + lines[0];
        partial = lines.pop()!;
        for (const line of lines) rows.push(JSON.parse(line));
      }
      if (partial) throw invalid();
    };
    if (projectId !== undefined) {
      // Projects share a bounded reader across owners. Keep the order within each project.
      for (const field of fields) await restoreField(field, readProjectParts ?? readFrom(this.history));
    } else {
      // Global lists share many short roots. Group their lookups within one collection,
      // never across the private boundary. Finish the batch before propagating failure.
      for (const isPrivate of [false, true]) {
        const read = batchPartReads(readFrom(isPrivate ? this.currentAuth : this.history));
        const group = fields.filter(field => privateFields.has(field) === isPrivate);
        for (let i = 0; i < group.length; i += BATCH) {
          const loaded = await Promise.allSettled(group.slice(i, i + BATCH).map(field => restoreField(field, read)));
          for (const item of loaded) if (item.status === 'rejected') throw item.reason;
        }
      }
    }
    for (const { index, id, ...credentials } of (result.migrationAuth ?? []) as MigrationAuth[]) {
      const row = (result.dataMigrations as DataMigration[] | undefined)?.[index];
      if (!row || row.id !== id) throw invalid();
      Object.assign(row, credentials);
    }
    delete result.migrationAuth;
    this.confirmed.set(plan.owner, plan);
    for (const field of registers) {
      if (result[field]) {
        stored[field] = Object.fromEntries(result[field] as [string, unknown][]);
        delete result[field];
      }
    }
    for (const field of ledgers) {
      const payload = result[field];
      if (!payload) continue;
      if (payload.length !== 1 || !payload[0] || typeof payload[0] !== 'object' ||
          Array.isArray(payload[0]) !== (field === 'scheduledJobRuns')) throw invalid();
      stored[field] = payload[0];
      delete result[field];
    }
    Object.assign(stored, result);
    if (projectId === undefined && result.deviceBindings) restoreDevices(input as CdsState);
    delete stored.historyV1;
  }
}
