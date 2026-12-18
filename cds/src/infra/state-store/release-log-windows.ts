import { createHash } from 'node:crypto';
import type { ReleaseRun } from '../../types.js';
import { withReleaseLogWindow } from '../../services/release-log-buffer.js';
import type { ISplitMongoCollection } from './mongo-split-store.js';

/** Only the Mongo projection carries the reference. Never expose it in the runtime state or an export. */
type StoredRun = ReleaseRun & { logWindowRef?: string };
type Runs = Record<string, ReleaseRun> | undefined;
export type WindowPart = { _id: string; text: string };
type Collection = ISplitMongoCollection<WindowPart>;

function identity(run: ReleaseRun): string {
  return JSON.stringify([run.projectId, run.releaseId, run.targetId, run.commitSha, run.startedAt, run.seq]);
}
function checksum(run: ReleaseRun, text: string): string {
  return createHash('sha256').update(identity(run)).update(text).digest('hex');
}

// Keep BSON well under the per-document limit even when a command emits a very long line.
function split(text: string): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 1024 * 1024, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}
function partIds(ref: string): string[] {
  if (typeof ref !== 'string' || !/^[\da-f]{64}:[1-9]\d{0,3}$/.test(ref)) return [];
  return Array.from({ length: Number(ref.slice(65)) }, (_, i) => ref + ':' + i);
}

/** Per snapshot, own strings (not live log entries). Only spill when the budget actually cuts a window. */
export class WindowProjection {
  readonly parts = new Map<string, string>();
  readonly active = new Set<string>();

  preserve(run: StoredRun, reduced: StoredRun): StoredRun {
    if (run.logWindowRef || !run.logs?.length) return reduced;
    if (run.logs.length === reduced.logs.length &&
      run.logs.every((line, i) => line.message === reduced.logs[i].message)) return reduced;
    const text = JSON.stringify(run.logs);
    const chunks = split(text);
    const ref = checksum(run, text) + ':' + chunks.length;
    const ids = partIds(ref);
    if (!ids.length) throw new RangeError('release log window too large');
    chunks.forEach((value, i) => this.parts.set(ids[i], value));
    return { ...reduced, logWindowRef: ref };
  }

  finish(runs: Runs): void {
    // The emergency retention step may also have removed entire releases.
    for (const run of Object.values(runs || {}) as StoredRun[]) {
      if (run.logWindowRef) for (const id of partIds(run.logWindowRef)) this.active.add(id);
    }
  }
}

export class ReleaseLogWindows {
  private readonly present = new Set<string>();
  private readonly staged = new Set<string>();
  private readonly unavailable = new Map<string, { ref: string; tail: string }>();
  constructor(private readonly collection: Collection) {}

  /** A damaged window degrades only this one release. Keep its pointer on unrelated writes. */
  pending(runs: Runs): Runs {
    if (!this.unavailable.size || !runs) return runs;
    const copy = { ...runs };
    for (const run of Object.values(runs)) {
      const missing = this.unavailable.get(identity(run));
      if (missing && missing.tail === JSON.stringify(run.logs)) {
        copy[run.releaseId] = { ...run, logWindowRef: missing.ref } as StoredRun;
      }
    }
    return copy;
  }

  async reopen(runs: Runs): Promise<Runs> {
    if (!runs) return runs;
    const refs = (Object.entries(runs) as [string, StoredRun][]).filter(([, run]) => run.logWindowRef);
    if (!refs.length) return runs;
    const restored = { ...runs };
    const ids = refs.flatMap(([, run]) => partIds(run.logWindowRef!));
    const data = new Map<string, string>();
    try {
      const parts = await this.collection.find({ _id: { $in: ids } }).toArray();
      for (const part of parts) data.set(part._id, part.text);
    } catch {
      // The global document still provides an honest, resumable suffix.
    }
    for (const [id, { logWindowRef: ref, ...run }] of refs) {
      restored[id] = run;
      const keys = partIds(ref!);
      const text = keys.map(k => data.get(k)).join('');
      if (keys.length && keys.every(k => data.has(k)) && checksum(run, text) === ref!.slice(0, 64)) {
        try {
          const logs = JSON.parse(text);
          if (Array.isArray(logs) && logs.length && logs.every(line => line && typeof line.message === 'string')) {
            restored[id] = withReleaseLogWindow(run, logs);
            for (const k of keys) this.present.add(k);
            continue;
          }
        } catch { /* Treat a malformed part as unavailable; never fail global startup. */ }
      }
      this.unavailable.set(identity(run), { ref: ref!, tail: JSON.stringify(run.logs) });
      console.warn('[storage] release log window unavailable, retaining its reference and inline tail');
    }
    return restored;
  }

  // A verified repair can reproduce the exact same digest and inline suffix.
  needsWrite(projection: WindowProjection): boolean {
    for (const id of projection.parts.keys()) if (projection.active.has(id) && !this.present.has(id)) return true;
    return false;
  }

  async prepare(projection: WindowProjection): Promise<void> {
    const ops = [];
    for (const [_id, text] of projection.parts) {
      if (projection.active.has(_id) && !this.present.has(_id)) {
        this.staged.add(_id);
        ops.push({ replaceOne: { filter: { _id }, replacement: { _id, text }, upsert: true } });
      }
    }
    if (ops.length) await this.collection.bulkWrite(ops);
  }

  /** Only retire known versions after the new global pointer was acknowledged. */
  async committed(projection: WindowProjection): Promise<void> {
    const obsolete = [...new Set([...this.present, ...this.staged])].filter(id => !projection.active.has(id));
    this.staged.clear();
    for (const id of projection.parts.keys()) if (projection.active.has(id)) this.present.add(id);
    for (const [run, missing] of this.unavailable) {
      const ids = partIds(missing.ref);
      if (ids.length && ids.every(id => !projection.active.has(id) || this.present.has(id))) {
        this.unavailable.delete(run);
      }
    }
    if (!obsolete.length) return;
    try {
      await this.collection.bulkWrite(obsolete.map(_id => ({ deleteOne: { filter: { _id } } })));
    } catch {
      for (const id of obsolete) this.staged.add(id);
      console.warn('[storage] release log window cleanup deferred');
    }
    // A failed acknowledgement may still have deleted a part. Never rely on it for reuse.
    for (const id of obsolete) this.present.delete(id);
  }
}
