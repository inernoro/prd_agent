import { createHash } from 'node:crypto';
import type { ReleaseRun } from '../../types.js';
import { RELEASE_MAX_LOGS, withReleaseLogWindow } from '../../services/release-log-buffer.js';
import { isReleaseRunTerminal } from '../../services/release-retention.js';
import type { ISplitMongoCollection } from './mongo-split-store.js';

/** Only the Mongo projection carries the reference. Never expose it in the runtime state or an export. */
type StoredRun = ReleaseRun & { logWindowRef?: string };
type Runs = Record<string, ReleaseRun> | undefined;
export type ReleaseRunOverflow = Record<string, string>;
export type WindowPart = { _id: string; text: string };
type Collection = ISplitMongoCollection<WindowPart>;

function identity(run: ReleaseRun): string {
  return JSON.stringify([run.projectId, run.releaseId, run.targetId, run.commitSha, run.startedAt, run.seq]);
}
function checksum(run: ReleaseRun, text: string): string {
  return createHash('sha256').update(identity(run)).update(text).digest('hex');
}
function recordChecksum(id: string, text: string): string {
  return createHash('sha256').update(JSON.stringify(['release-record-v1', id])).update(text).digest('hex');
}
function decodeRecord(id: string, text: string): StoredRun | undefined {
  try {
    const run: StoredRun = JSON.parse(text);
    if (run?.releaseId === id && isReleaseRunTerminal(run.status) && Array.isArray(run.logs)) return run;
  } catch { /* An invalid record must not prevent other releases from reopening. */ }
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

// 数组本身、seq 和最后一行都不能证明早期日志未被原地修改。
// 只记普通标量行的浅快照，字符串共享。数组淘汰后不保留引用、分片正文或 JSON 副本。
type Lines = ReleaseRun['logs'];
type SeenWindow = { owner: string; ref: string; lines: Lines };

function plainLines(logs: Lines, previous?: Lines): boolean {
  if (!Array.isArray(logs) || Object.getPrototypeOf(logs) !== Array.prototype
    || logs.length > RELEASE_MAX_LOGS || 'toJSON' in logs
    || (previous && logs.length !== previous.length)) return false;
  for (let i = 0; i < logs.length; i++) {
    const line = Object.getOwnPropertyDescriptor(logs, i)?.value as Lines[number] | undefined;
    if (!line || Object.getPrototypeOf(line) !== Object.prototype || 'toJSON' in line) return false;
    const keys = Object.keys(line);
    const before = previous?.[i];
    const oldKeys = before && Object.keys(before);
    if (oldKeys && oldKeys.length !== keys.length) return false;
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j] as keyof typeof line;
      const descriptor = Object.getOwnPropertyDescriptor(line, key);
      if (!descriptor || !('value' in descriptor)) return false;
      const value = descriptor.value;
      if (value != null && typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean') return false;
      if (before && (oldKeys![j] !== key || value !== before[key])) return false;
    }
  }
  return true;
}

class ConfirmedWindows {
  private readonly seen = new WeakMap<Lines, SeenWindow>();
  constructor(private readonly present: ReadonlySet<string>) {}

  remember(run: ReleaseRun, ref: string): void {
    if (plainLines(run.logs)) {
      this.seen.set(run.logs, { owner: identity(run), ref, lines: run.logs.map(line => ({ ...line })) });
    }
  }

  find(run: ReleaseRun): string | undefined {
    const last = this.seen.get(run.logs);
    if (!last || last.owner !== identity(run)) return;
    const keys = partIds(last.ref);
    if (keys.length && keys.every(key => this.present.has(key)) && plainLines(run.logs, last.lines)) return last.ref;
  }
}

/** Per snapshot, own strings (not live log entries). Only spill when the budget actually cuts a window. */
export class WindowProjection {
  readonly parts = new Map<string, string>();
  readonly active = new Set<string>();
  readonly overflow: Map<string, string>;

  constructor(missing?: ReadonlyMap<string, string>, private readonly confirmed?: ConfirmedWindows) {
    this.overflow = new Map(missing);
  }

  private stage(hash: string, text: string): string {
    const chunks = split(text);
    const ref = hash + ':' + chunks.length;
    const ids = partIds(ref);
    if (!ids.length) throw new RangeError('release window too large');
    chunks.forEach((value, i) => this.parts.set(ids[i], value));
    return ref;
  }

  preserve(run: StoredRun, reduced: StoredRun): StoredRun {
    if (run.logWindowRef || !run.logs?.length) return reduced;
    if (run.logs.length === reduced.logs.length &&
      run.logs.every((line, i) => line.message === reduced.logs[i].message)) return reduced;
    const prior = this.confirmed?.find(run);
    if (prior) return { ...reduced, logWindowRef: prior };
    const text = JSON.stringify(run.logs);
    const ref = this.stage(checksum(run, text), text);
    this.confirmed?.remember(run, ref);
    return { ...reduced, logWindowRef: ref };
  }

  // The emergency budget chooses what stays inline. Only state-level retention may
  // delete a release. Preserve the metadata and keep its existing log window live.
  spill(all: Record<string, StoredRun>, inline: Record<string, ReleaseRun>): void {
    for (const [id, run] of Object.entries(all)) {
      if (Object.hasOwn(inline, id)) continue;
      const text = JSON.stringify(run);
      this.overflow.set(id, this.stage(recordChecksum(id, text), text));
      if (run.logWindowRef) for (const key of partIds(run.logWindowRef)) this.active.add(key);
    }
  }

  finish(runs: Runs): void {
    for (const run of Object.values(runs || {}) as StoredRun[]) {
      this.overflow.delete(run.releaseId);
      if (run.logWindowRef) for (const id of partIds(run.logWindowRef)) this.active.add(id);
    }
    for (const ref of this.overflow.values()) for (const key of partIds(ref)) this.active.add(key);
  }
}

export class ReleaseLogWindows {
  private readonly present = new Set<string>();
  private readonly confirmed = new ConfirmedWindows(this.present);
  private readonly staged = new Set<string>();
  private readonly unavailable = new Map<string, { ref: string; tail: string }>();
  private readonly missingRecords = new Map<string, string>();
  constructor(private readonly collection: Collection) {}

  needsCleanup(): boolean { return this.staged.size > 0; }

  projection(replaceState: boolean, idle = false): WindowProjection {
    // 在途写可能在下一份快照落库前回收旧分片。排队、导入与整库重写仍自带完整数据。
    return new WindowProjection(replaceState ? undefined : this.missingRecords,
      idle && !replaceState ? this.confirmed : undefined);
  }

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

  private async readParts(ids: string[]): Promise<Map<string, string>> {
    const data = new Map<string, string>();
    if (!ids.length) return data;
    try {
      const parts = await this.collection.find({ _id: { $in: ids } }).toArray();
      for (const part of parts) data.set(part._id, part.text);
    } catch {
      // Callers retain the original reference on a failed read.
    }
    return data;
  }

  async reopen(runs: Runs, overflow?: ReleaseRunOverflow): Promise<Runs> {
    if (overflow) {
      const restored = new Map(Object.entries(runs ?? {}));
      const data = await this.readParts(Object.values(overflow).flatMap(partIds));
      for (const [id, ref] of Object.entries(overflow)) {
        if (restored.has(id)) continue;
        const keys = partIds(ref);
        const text = keys.map(key => data.get(key)).join('');
        if (keys.length && keys.every(key => data.has(key)) && recordChecksum(id, text) === ref.slice(0, 64)) {
          const run = decodeRecord(id, text);
          if (run) {
            restored.set(id, run);
            for (const key of keys) this.present.add(key);
            continue;
          }
        }
        this.missingRecords.set(id, ref);
      }
      if (this.missingRecords.size) console.warn('[storage] unavailable release records, retaining references:', this.missingRecords.size);
      runs = Object.fromEntries(restored);
    }
    if (!runs) return runs;
    const refs = (Object.entries(runs) as [string, StoredRun][]).filter(([, run]) => run.logWindowRef);
    if (!refs.length) return runs;
    const restored = { ...runs };
    const ids = refs.flatMap(([, run]) => partIds(run.logWindowRef!));
    const data = await this.readParts(ids);
    for (const [id, { logWindowRef: ref, ...run }] of refs) {
      restored[id] = run;
      const keys = partIds(ref!);
      const text = keys.map(k => data.get(k)).join('');
      if (keys.length && keys.every(k => data.has(k)) && checksum(run, text) === ref!.slice(0, 64)) {
        try {
          const logs = JSON.parse(text);
          if (Array.isArray(logs) && logs.length && logs.every(line => line && typeof line.message === 'string')) {
            restored[id] = withReleaseLogWindow(run, logs);
            this.confirmed.remember(restored[id], ref!);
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
    for (const [id, ref] of this.missingRecords) {
      if (projection.overflow.get(id) !== ref) this.missingRecords.delete(id);
    }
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
