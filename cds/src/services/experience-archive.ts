import { isDeepStrictEqual } from 'node:util';
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import type { EvidenceInput } from '../shared/experience-diagnostics.js';

type Receipt = EvidenceInput & { receivedBuild: string; receivedAt: number };
type ArchiveRecord = Receipt & { _id: string; cursor: string };

/** Append-only evidence, separate from state snapshots and the in-memory diagnostics ring. */
export class ExperienceArchive {
  private opening?: Promise<Collection<ArchiveRecord>>;
  private client?: MongoClient;

  constructor(private readonly uri: string, private readonly database: string) {}

  private collection(): Promise<Collection<ArchiveRecord>> {
    if (this.opening) return this.opening;
    const client = new MongoClient(this.uri, {
      maxPoolSize: 3, serverSelectionTimeoutMS: 2_000, connectTimeoutMS: 2_000,
      socketTimeoutMS: 5_000, waitQueueTimeoutMS: 2_000,
      writeConcern: { w: 'majority', journal: true, wtimeoutMS: 3_000 },
      readConcern: { level: 'majority' },
    });
    this.client = client;
    this.opening = client.connect().then(async () => {
      const rows = client.db(this.database).collection<ArchiveRecord>('cds_browser_experience');
      await rows.createIndex({ cursor: 1 }, { unique: true });
      return rows;
    }).catch(async error => {
      if (this.client === client) {
        this.opening = undefined;
        this.client = undefined;
      }
      await client.close().catch(() => undefined);
      throw error;
    });
    return this.opening;
  }

  async append(events: EvidenceInput[], receivedBuild: string): Promise<string[]> {
    if (!events.length) return [];
    const receivedAt = Date.now();
    const rows = await this.collection();
    // The server receipt time and same-millisecond order survive retries and updates.
    const result = await rows.bulkWrite(events.map(({ id, clientBuild, source, sample }) => ({
      updateOne: {
        filter: { _id: id }, upsert: true,
        update: { $setOnInsert: {
          id, clientBuild, source, sample, receivedAt, receivedBuild,
          cursor: `${receivedAt}-${new ObjectId().toHexString()}`,
        } },
      },
    })));
    const ids = events.map(event => event.id);
    if (result.upsertedCount === events.length) return ids;

    // Matching an existing id alone never proves the same payload was saved.
    const stored = await rows.find({ _id: { $in: ids } }).toArray();
    const acknowledged = new Set(ids);
    for (const { id, clientBuild, source, sample } of events) {
      const saved = stored.find(row => row._id === id);
      if (!saved) throw new Error('Browser receipt not yet visible');
      if (saved.clientBuild !== clientBuild || saved.source !== source || !isDeepStrictEqual(saved.sample, sample)) {
        acknowledged.delete(id);
      }
    }
    return [...acknowledged];
  }

  async read(after?: string, limit = 100): Promise<{ rows: Receipt[]; next?: string }> {
    if ((after !== undefined && !/^\d{13}-[0-9a-f]{24}$/.test(after)) ||
        !Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid archive page');
    const rows = await this.collection();
    const entries = await rows.find(after ? { cursor: { $gt: after } } : {})
      .sort({ cursor: 1 }).limit(limit + 1).toArray();
    return {
      rows: entries.slice(0, limit).map(({ _id, cursor, ...row }) => row),
      next: entries.length > limit ? entries[limit - 1].cursor : undefined,
    };
  }

  async close(): Promise<void> {
    const { client, opening } = this;
    this.opening = undefined;
    this.client = undefined;
    await opening?.catch(() => undefined);
    await client?.close();
  }
}
