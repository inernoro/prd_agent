import { createHash } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import type { Collection } from 'mongodb';
import { libraryProjection } from './design-library-store.js';
import { mongoReadMeter } from './mongo-read-meter.js';
import { REVISION_STREAM_BATCH_SIZE } from './project-revision-store.js';

// One short-lived, bounded read model per project. Changing the encoding or
// reducer also requires changing the format. The field selection is automatic.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const format = digest(JSON.stringify([1, libraryProjection]));
const packedFormat = digest(JSON.stringify([format, 'gzip-base64-v1']));
const pack = promisify(gzip);
const unpack = promisify(gunzip);
const lifetime = 24 * 60 * 60 * 1000;
const maxBytes = 4 * 1024 * 1024;
const maxDecoded = 16 * 1024 * 1024;
const minRows = 1024;
const proofStepMs = 1500;
const proofLimitMs = 12_000;

// Process totals only. No project names, exception strings, identifiers or card fields.
const counters = {
  miss: 0, invalid: 0, readError: 0, verified: 0, restored: 0, invalidState: 0,
  small: 0, busy: 0, scheduled: 0, oversized: 0, encodeError: 0, compressionError: 0,
  collectionError: 0, expiryIndexError: 0, sourceIndexError: 0, proofError: 0, writeError: 0,
  proofTimeout: 0, proofLimit: 0, proofInvalid: 0, proofIncomplete: 0, proofComplete: 0,
  maxProofRows: 0, maxProofMs: 0,
  written: 0, compressed: 0, maxRawBytes: 0, maxStoredBytes: 0,
};
export const libraryCheckpointStats = () => ({ ...counters });
export function recordLibraryRestore(restored: boolean) {
  counters[restored ? 'restored' : 'invalidState']++;
}
class SnapshotTooLarge extends RangeError {}
/** Stop on an oversized value while traversing; don't stringify an arbitrarily
 * large project only to discard it afterwards. Check actual UTF-8 bytes on write. */
export function encodeLibrarySnapshot(value: unknown): string {
  let remaining = maxDecoded;
  return JSON.stringify(value, (key, item) => {
    const bytes = typeof item === 'string' ? Buffer.byteLength(item) : 0;
    remaining -= Buffer.byteLength(key) + 1 + bytes;
    if (bytes > maxBytes || remaining < 0) throw new SnapshotTooLarge('Library checkpoint too large');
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
async function checksum(source: Source, projectId: string, revision: number, body: string, encoding: string) {
  const hash = createHash('sha256').update(JSON.stringify([encoding, projectId, revision, digest(body)]));
  // The driver's default deadline includes all batches and time spent yielding
  // between them. Bound each fetch independently and cap the whole scan too.
  const batches = Math.ceil(revision / REVISION_STREAM_BATCH_SIZE);
  const limit = AbortSignal.timeout(Math.min(proofLimitMs, (batches + 1) * proofStepMs));
  const started = performance.now();
  let expected = 0;
  try {
    const cursor = source.find<Identity>({ projectId, revision: { $gt: 0, $lte: revision } }, {
      projection: { _id: 0, revision: 1, 'request.fingerprint': 1, 'request.key': 1 }, hint: keys,
      timeoutMS: proofStepMs, timeoutMode: 'iteration', signal: limit,
    }).sort({ revision: 1 }).batchSize(REVISION_STREAM_BATCH_SIZE);
    await mongoReadMeter.scan('design-library-keys', cursor, row => {
      if (row.revision !== expected + 1 || typeof row.request?.key !== 'string' || typeof row.request.fingerprint !== 'string') {
        counters.proofInvalid++;
        throw new Error('Invalid library revision');
      }
      expected++;
      hash.update(JSON.stringify([row.revision, row.request.fingerprint, row.request.key]));
    });
    limit.throwIfAborted();
    if (expected !== revision) {
      counters.proofIncomplete++;
      throw new Error('Incomplete library prefix');
    }
    counters.proofComplete++;
    return hash.digest('hex');
  } catch (error) {
    if (limit.aborted) counters.proofLimit++;
    else if (error instanceof Error && error.name === 'MongoOperationTimeoutError') counters.proofTimeout++;
    throw error;
  } finally {
    counters.maxProofRows = Math.max(counters.maxProofRows, expected);
    counters.maxProofMs = Math.max(counters.maxProofMs, Math.ceil(performance.now() - started));
  }
}

export class DesignLibraryCheckpoints {
  private pending?: Promise<void>;
  private stopping = false;
  constructor(private readonly source: () => Promise<Source>,
    private readonly cache: () => Promise<Collection<LibraryCheckpoint>>) {}

  async restore(projectId: string) {
    try {
      return await this.read(projectId);
    } catch (error) {
      counters.readError++;
      throw error;
    }
  }

  private async read(projectId: string) {
    const cache = await this.cache();
    const [row] = await mongoReadMeter.read('design-library-checkpoint',
      cache.find({ _id: projectId, format: { $in: [format, packedFormat] }, expiresAt: { $gt: new Date() } }, { timeoutMS: 350 }).limit(1));
    if (!row) { counters.miss++; return; }
    if (row._id !== projectId || !Number.isSafeInteger(row.revision) || row.revision < minRows ||
        typeof row.body !== 'string' || Buffer.byteLength(row.body) > maxBytes ||
        row.checksum !== await checksum(await this.source(), projectId, row.revision, row.body, row.format)) {
      counters.invalid++;
      return;
    }
    // Validate the stored bytes before decompressing. Bound the output independently.
    const body = row.format === packedFormat
      ? (await unpack(Buffer.from(row.body, 'base64'), { maxOutputLength: maxDecoded })).toString('utf8')
      : row.body;
    counters.verified++;
    return { revision: row.revision, body };
  }

  // At most one background build per controller. Never queue entire projects
  // behind a slow database or put index preparation on the request path.
  async schedule(projectId: string, revision: number, encode: () => string) {
    if (revision < minRows) { counters.small++; return; }
    if (this.pending || this.stopping) { counters.busy++; return; }
    counters.scheduled++;
    this.pending = this.write(projectId, revision, encode).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async write(projectId: string, revision: number, encode: () => string) {
    await setImmediate();
    if (this.stopping) return;
    let stage: keyof typeof counters = 'encodeError';
    try {
      let body = encode();
      const bytes = Buffer.byteLength(body);
      counters.maxRawBytes = Math.max(counters.maxRawBytes, bytes);
      if (bytes > maxDecoded) { counters.oversized++; return; }
      // Retain the original format for small projects and older controllers.
      const compressed = bytes > maxBytes;
      const encoding = compressed ? packedFormat : format;
      if (compressed) {
        stage = 'compressionError';
        body = (await pack(body, { level: 1 })).toString('base64');
        if (Buffer.byteLength(body) > maxBytes) { counters.oversized++; return; }
      }
      if (this.stopping) return;
      stage = 'collectionError';
      const [source, cache] = await Promise.all([this.source(), this.cache()]);
      if (this.stopping) return;
      stage = 'expiryIndexError';
      await cache.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, timeoutMS: 3000 });
      if (this.stopping) return;
      stage = 'sourceIndexError';
      await source.createIndex(keys, { timeoutMS: 30_000 });
      if (this.stopping) return;
      stage = 'proofError';
      const proof = await checksum(source, projectId, revision, body, encoding);
      if (this.stopping) return;
      stage = 'writeError';
      const expiresAt = new Date(Date.now() + lifetime);
      await cache.replaceOne({ _id: projectId, $or: [{ revision: { $lte: revision } }, { expiresAt: { $lte: new Date() } }] },
        { format: encoding, revision, body, checksum: proof, expiresAt }, { upsert: true, timeoutMS: 1500 });
      counters.written++;
      if (compressed) counters.compressed++;
      counters.maxStoredBytes = Math.max(counters.maxStoredBytes, Buffer.byteLength(body));
    } catch (error) {
      if (error instanceof SnapshotTooLarge) { counters.oversized++; return; }
      counters[stage]++;
      throw error;
    }
  }

  async finish() {
    // A pending index build must not prolong a controller rollout.
    if (this.pending) await Promise.race([this.pending.catch(() => undefined), setTimeout(250, undefined, { ref: false })]);
    this.stopping = true;
  }
}
