import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, rename } from 'node:fs/promises';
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
  let queue = Promise.resolve();
  function append(row: typeof boot) {
    queue = queue.then(async () => {
      if (!isAbsolute(folder) || !(await lstat(folder)).isDirectory()) throw new Error('invalid directory');
      const old = await lstat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      if (old && !old.isFile()) throw new Error('invalid journal');
      if (old && old.size >= 512 * 1024) await rename(file, file + '.1');
      const fd = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o640);
      try { await fd.writeFile(JSON.stringify(row) + '\n'); await fd.sync(); } finally { await fd.close(); }
    }).catch(() => { console.warn('[perception] 正式变更记录写入失败，请检查独立挂载'); });
  }
  if (process.env.CDS_PERCEPTION_RECORD_BOOT === '1') append(boot);
  const detach = cdsEventsBus.subscribe(e => {
    const change = productionChange(e, lookup, Date.now());
    if (change) append(change);
  });
  return async () => { detach(); await queue; };
}
