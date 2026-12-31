import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, open, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { cdsEventsBus, type CdsEventEnvelope } from './cds-events-bus.js';
import { releaseEventTypeForStatus } from './release-events.js';
import type { ReleaseRunStatus, ReleaseTarget } from '../types.js';

type Lookup = (id: string) => Pick<ReleaseTarget,'id' | 'projectId' | 'environment'> | undefined;
const rolledBack = releaseEventTypeForStatus('rollback_success');
const kinds = new Map<string | null, string>([
  [releaseEventTypeForStatus('running'), 'start'],
  [releaseEventTypeForStatus('success'), 'success'],
  [releaseEventTypeForStatus('failed'), 'fail'],
  [rolledBack, 'success'],
]);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const rotationBytes = 512 * 1024;
const maxLine = 512; // perception.changes.parse
const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function regular(path: string) {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('invalid journal');
  return info;
}

// Keep a bounded, durable gap notice until the release ledger has been reconciled.
// Never copy an untrusted fragment (which could contain private data) into the notice.
async function rememberGap(folder: string, marker: string, history: boolean, tail: Buffer) {
  const fd = await open(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | safeOpen, 0o600);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('invalid gap notice');
    if (info.size < 64 * 1024) {
      const sha256 = createHash('sha256').update(tail).digest('hex');
      await fd.writeFile(JSON.stringify({ at: Date.now(), history, bytes: tail.length, sha256 }) + '\n');
    }
    await fd.sync();
  } finally { await fd.close(); }
  const dir = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | safeOpen);
  try { await dir.sync(); } finally { await dir.close(); }
  console.warn('[perception] 正式变更记录末行不完整，请核对发布单和启动记录。');
}

// The CDS control plane is the sole writer. Inspect both generations before rotation:
// appending to a torn line would make the next healthy release unreadable as well.
async function checkTail(folder: string, file: string, history: boolean, repair: boolean) {
  const path = history ? file + '.1' : file;
  if (!await regular(path)) return 0;
  const fd = await open(path, (repair ? constants.O_RDWR : constants.O_RDONLY) | safeOpen);
  try {
    const info = await fd.stat();
    const size = info.size;
    if (!info.isFile() || info.nlink !== 1 || size > rotationBytes + maxLine) throw new Error('invalid journal');
    if (!size) return 0;
    // Appends need only the tail. The minute check also detects older glued rows in
    // either generation, even when the most recent append was successful.
    const end = Buffer.alloc(repair ? Math.min(size, maxLine + 1) : size);
    if ((await fd.read(end, 0, end.length, size - end.length)).bytesRead !== end.length) throw new Error('short read');
    if (!repair) {
      const lines = end.toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      for (const line of lines) {
        if (Buffer.byteLength(line) > maxLine) throw new Error('invalid line');
        JSON.parse(line);
      }
      return size;
    }
    const tail = end.subarray(end.lastIndexOf(10) + 1);
    if (!tail.length) return size;
    if (tail.length > maxLine) throw new Error('invalid line');
    try { JSON.parse(tail.toString('utf8')); }
    catch {
      await rememberGap(folder, file + '.incomplete', history, tail);
      await fd.truncate(size - tail.length);
      await fd.sync();
      return size - tail.length;
    }
    // The JSON itself made it to disk. Restore only its separator, without reporting loss.
    if (history) return size;
    await fd.write('\n', size);
    await fd.sync();
    return size + 1;
  } finally { await fd.close(); }
}

/** An unclassified destination is not proof of production. Do not copy operator, log, host or commit. */
export function productionChange(e: Pick<CdsEventEnvelope,'type' | 'data'>, lookup: Lookup, now: number) {
  const phase = e.type && kinds.get(e.type);
  const data = e.data as Record<string, unknown> | undefined;
  if (!phase || !data || typeof data.releaseId !== 'string' || !data.releaseId
    || typeof data.targetId !== 'string' || !data.targetId || data.projectId !== 'prd-agent') return;
  if (data.status !== undefined && (typeof data.status !== 'string'
    || releaseEventTypeForStatus(data.status as ReleaseRunStatus) !== e.type)) return;
  const target = lookup(data.targetId);
  if (target?.environment !== 'production' || target.id !== data.targetId || target.projectId !== data.projectId) return;
  const rollback = e.type === rolledBack || data.rollbackOf || String(data.status).startsWith('rollback_');
  return { project: data.projectId, run: digest(JSON.stringify([data.projectId, data.targetId, data.releaseId])),
    kind: (rollback ? 'rollback.' : 'release.') + phase, at: now };
}

const boot = { project: 'cds-self-monitor', run: digest(randomUUID()), kind: 'process.start', at: Date.now() };
export function attachProductionChanges(lookup: Lookup, directory = process.env.CDS_PERCEPTION_CHANGES_DIR) {
  if (!directory) return;
  const folder = directory;
  const file = join(folder, 'cds-changes.jsonl');
  // Only keep the redacted projection. A retry of an uncertain fsync uses the same run and
  // phase, so the reader cannot turn it into another notification.
  const pending = new Map<string, typeof boot>();
  let writing: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let closing = false, failed = false, lost = false;

  async function checkPath(repair = false) {
    if (!isAbsolute(folder) || !(await lstat(folder)).isDirectory()) throw new Error('invalid directory');
    await checkTail(folder, file, true, repair);
    return checkTail(folder, file, false, repair);
  }

  async function healthy() {
    try {
      await checkPath();
      await access(folder, constants.W_OK | constants.X_OK);
      if (await regular(file)) await access(file, constants.W_OK);
      if (await regular(file + '.incomplete')) return false;
      const first = pending.values().next().value;
      return !lost && !failed && (!first || Date.now() - first.at < 60_000);
    } catch { return false; }
  }

  async function flush() {
    try {
      for (const [key, row] of pending) {
        const size = await checkPath(true);
        if (size >= rotationBytes) await rename(file, file + '.1');
        const fd = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | safeOpen, 0o640);
        try { await fd.writeFile(JSON.stringify(row) + '\n'); await fd.sync(); } finally { await fd.close(); }
        pending.delete(key);
      }
      failed = false;
    } catch {
      if (!failed) console.warn('[perception] 正式变更记录写入失败，请检查独立挂载');
      failed = true;
    }
  }

  function drain() {
    if (!writing && pending.size) {
      writing = flush().finally(() => {
        writing = undefined;
        if (pending.size && !closing) {
          retry = setTimeout(() => { retry = undefined; drain(); }, 5000);
          retry.unref();
        }
      });
    }
    return writing;
  }

  function append(row: typeof boot) {
    const key = row.run + '/' + row.kind;
    if (pending.has(key)) return;
    if (pending.size >= 256) {
      if (!lost) console.warn('[perception] 正式变更队列已满，请按发布单核对遗漏。');
      lost = true;
      return;
    }
    pending.set(key, row);
    if (!retry) drain();
  }
  if (process.env.CDS_PERCEPTION_RECORD_BOOT === '1') append(boot);
  const detach = cdsEventsBus.subscribe(e => {
    const change = productionChange(e, lookup, Date.now());
    if (change) append(change);
  });
  async function close() {
    closing = true;
    detach();
    clearTimeout(retry);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([drain(), new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]);
      return !pending.size && !lost;
    } finally { clearTimeout(timer); }
  }
  return { healthy, close };
}
