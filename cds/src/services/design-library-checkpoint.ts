import { createHash } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import type { Collection } from 'mongodb';
import { libraryProjection } from './design-library-store.js';
import { mongoReadMeter } from './mongo-read-meter.js';
import { REVISION_STREAM_BATCH_SIZE } from './project-revision-store.js';

// One short-lived, bounded read model per project. Changing the encoding or
// reducer also requires changing the format. The field selection is automatic.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const format = digest(JSON.stringify([1, libraryProjection]));
const lifetime = 24 * 60 * 60 * 1000;
const maxBytes = 4 * 1024 * 1024;
const minRows = 1024;
/** Stop on an oversized value while traversing; don't stringify an arbitrarily
 * large project only to discard it afterwards. Check actual UTF-8 bytes on write. */
export function encodeLibrarySnapshot(value: unknown): string {
  let remaining = maxBytes;
  return JSON.stringify(value, (key, item) => {
    remaining -= key.length + 1 + (typeof item === 'string' ? item.length : 0);
    if (remaining < 0) throw new RangeError('Library checkpoint too large');
    return item;
  });
}

const keys = { projectId: 1, revision: 1, 'request.fingerprint': 1, 'request.key': 1 } as const;
type Source = Pick<Collection<{ _id: string; projectId: string; revision: number }>, 'createIndex' | 'find'>;
type Identity = { revision: number; request: { fingerprint: string; key: string } };
export type LibraryCheckpoint = {
  _id: string; format: string; revision: number; expiresAt: Date; checksum: string; body: string;
};

// The log is immutable. Bind the projection to every request identity in its
// prefix, not just a high-water mark. A missing index must not cause a second
// fetch of every media document. Never send these identities to the client.
async function checksum(source: Source, projectId: string, revision: number, body: string) {
  const hash = createHash('sha256').update(JSON.stringify([format, projectId, revision, digest(body)]));
  const cursor = source.find<Identity>({ projectId, revision: { $gt: 0, $lte: revision } }, {
    projection: { _id: 0, revision: 1, 'request.fingerprint': 1, 'request.key': 1 }, hint: keys, timeoutMS: 1500,
  }).sort({ revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
  let expected = 0;
  await mongoReadMeter.scan('design-library-keys', cursor, row => {
    if (row.revision !== ++expected || typeof row.request?.key !== 'string' || typeof row.request.fingerprint !== 'string') {
      throw new Error('Invalid library revision');
    }
    hash.update(JSON.stringify([row.revision, row.request.fingerprint, row.request.key]));
  });
  if (expected !== revision) throw new Error('Incomplete library prefix');
  return hash.digest('hex');
}

export class DesignLibraryCheckpoints {
  private pending?: Promise<void>;
  private stopping = false;
  constructor(private readonly source: () => Promise<Source>,
    private readonly cache: () => Promise<Collection<LibraryCheckpoint>>) {}

  async restore(projectId: string) {
    const cache = await this.cache();
    const [row] = await mongoReadMeter.read('design-library-checkpoint',
      cache.find({ _id: projectId, format, expiresAt: { $gt: new Date() } }, { timeoutMS: 350 }).limit(1));
    if (!row || row._id !== projectId || !Number.isSafeInteger(row.revision) || row.revision < minRows ||
        typeof row.body !== 'string' || Buffer.byteLength(row.body) > maxBytes) return;
    const source = await this.source();
    if (row.checksum === await checksum(source, projectId, row.revision, row.body)) {
      return { revision: row.revision, body: row.body };
    }
  }

  // At most one background build per controller. Never queue entire projects
  // behind a slow database or put index preparation on the request path.
  async schedule(projectId: string, revision: number, encode: () => string) {
    if (revision < minRows || this.pending || this.stopping) return;
    this.pending = this.write(projectId, revision, encode).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async write(projectId: string, revision: number, encode: () => string) {
    await setImmediate();
    if (this.stopping) return;
    const body = encode();
    if (Buffer.byteLength(body) > maxBytes) return;
    const [source, cache] = await Promise.all([this.source(), this.cache()]);
    if (this.stopping) return;
    await cache.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, timeoutMS: 3000 });
    if (this.stopping) return;
    await source.createIndex(keys, { timeoutMS: 30_000 });
    if (this.stopping) return;
    const proof = await checksum(source, projectId, revision, body);
    if (this.stopping) return;
    const expiresAt = new Date(Date.now() + lifetime);
    await cache.replaceOne({ _id: projectId, $or: [{ revision: { $lte: revision } }, { expiresAt: { $lte: new Date() } }] },
      { format, revision, body, checksum: proof, expiresAt }, { upsert: true, timeoutMS: 1500 });
  }

  async finish() {
    // A pending index build must not prolong a controller rollout.
    if (this.pending) await Promise.race([this.pending.catch(() => undefined), setTimeout(250, undefined, { ref: false })]);
    this.stopping = true;
  }
}
