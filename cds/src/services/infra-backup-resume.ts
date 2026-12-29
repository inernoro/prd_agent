import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  backupCoverageGaps, backupFileName, INFRA_BACKUP_HEALTH_FILE, INFRA_BACKUP_INTERVAL_MS,
  type BackupOutcome, type BackupPlan, type BackupTarget,
} from './infra-backup-schedule.js';
import type { BackupRetentionService } from './backup-retention.js';
import type { BackupHealthRecord } from './backup-panel.js';

import { createHash, randomUUID } from 'node:crypto';
import { inspectR2BackupObject, type R2BackupConfig, type VerifiedRemoteBackup } from './infra-backup-r2.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { createExternalResponseAudit } from './standby-response-audit.js';

type Receipt = {
  id: string; projectId: string; fileName: string; remoteObjectKey: string; sha256: string; bytes: number;
};
type RecordOnDisk = BackupHealthRecord & { startupRetryAt?: string; coverageComplete?: boolean };
const isoMs = (value: unknown) => {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) && new Date(t).toISOString() === value ? t : NaN;
};
function exportedAt(target: BackupTarget, file: string): number {
  const stamp = /-auto-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\./.exec(file);
  if (!stamp) return NaN;
  const [, y, m, d, hh, mm, ss] = stamp;
  const value = y + '-' + m + '-' + d + 'T' + hh + ':' + mm + ':' + ss + '.000Z';
  return backupFileName(target.projectId, target.id, target.kind, value) === file ? isoMs(value) : NaN;
}
const idOf = (r: { projectId?: string | null; id?: string }) => JSON.stringify([r.projectId, r.id]);

/** No report is treated as a new backup. Only an earlier, independently
 * verified automatic copy may cover a target until its original deadline. */
export interface BackupResume {
  due: number;
  completedAt: string;
  retry: BackupTarget[];
  retained: BackupOutcome[];
  retainedBytes: number;
  syncDeadline: () => Promise<void>;
}
type Candidate = Omit<BackupResume, 'syncDeadline'> & {
  targets: (Receipt & { containerName: string; stateDatabase?: string })[];
};
export function previousAutomaticCopies(plan: BackupPlan, health: RecordOnDisk, options: {
  now: number; startupDelay: number; prefix: string; stateDatabase?: string;
}): Candidate | null {
  const { completedAt, localVerifiedAt, remoteVerifiedAt, failedTargets, offsiteOnlyTargets, coverageGaps, objects } = health;
  const last = isoMs(completedAt), checked = isoMs(health.startupRetryAt ?? completedAt);
  if (!completedAt || !Number.isFinite(last) || !(last <= checked && checked <= options.now) ||
      last + INFRA_BACKUP_INTERVAL_MS <= options.now ||
      !Number.isSafeInteger(options.startupDelay) || options.startupDelay <= 0 || !Number.isFinite(options.now) ||
      !Array.isArray(failedTargets) || !Array.isArray(offsiteOnlyTargets) ||
      !Array.isArray(coverageGaps) || !Array.isArray(objects) || !objects.length || objects.length !== plan.targets.length ||
      objects.length > 128) return null;

  const pending = new Map(plan.targets.map(t => [idOf(t), t]));
  const unsupported = new Map(backupCoverageGaps(plan).map(g => [idOf(g), g.reason]));
  if (pending.size !== plan.targets.length || unsupported.size !== backupCoverageGaps(plan).length ||
      [...unsupported.keys()].some(key => pending.has(key))) return null;
  // A per-target failure does not erase receipts from other projects.
  // A failed target has no usable receipt, even if a file happens to exist.
  const failed = new Set<string>();
  for (const row of [...failedTargets, ...offsiteOnlyTargets]) {
    if (!row?.projectId || !row.id || !pending.has(idOf(row)) || failed.has(idOf(row))) return null;
    failed.add(idOf(row));
  }
  const verified = (when: string | undefined | null, failures: number) => failures
    ? when == null || isoMs(when) <= last
    : when === completedAt;
  if (!verified(localVerifiedAt, failedTargets.length) || !verified(remoteVerifiedAt, failed.size)) return null;
  const retryIds = new Set<string>();
  for (const gap of coverageGaps) {
    if (!gap || typeof gap.reason !== 'string' || !gap.reason || !gap.projectId || !gap.id) return null;
    const key = idOf(gap);
    if (unsupported.has(key) && unsupported.get(key) === gap.reason) unsupported.delete(key);
    else if (pending.has(key) && !retryIds.has(key)) retryIds.add(key);
    else return null;
  }
  if (unsupported.size || health.coverageComplete !== (!coverageGaps.length && !failed.size)) return null;
  for (const key of failed) retryIds.add(key);
  const retained: BackupOutcome[] = [], targets: Candidate['targets'] = [];
  const seen = new Set<string>();
  let earliest = Infinity, retainedBytes = 0;
  for (const record of objects) {
    if (!record) return null;
    const key = idOf(record);
    const target = pending.get(key);
    const { fileName, remoteObjectKey, bytes, sha256 } = record;
    if (!target || !target.projectId || !target.id || !target.containerName) return null;
    pending.delete(key);
    if (failed.has(key)) continue;
    if (!fileName || seen.has(fileName) ||
        !Number.isSafeInteger(bytes) || !bytes || bytes < 0 || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) ||
        remoteObjectKey !== [options.prefix, fileName].filter(Boolean).join('/')) return null;
    seen.add(fileName);
    const start = exportedAt(target, fileName);
    if (!Number.isFinite(start) || start > checked) return null;
    earliest = Math.min(earliest, start);
    if (retryIds.has(key)) continue;
    const { projectId, id, containerName } = target;
    const copy = { projectId, id, fileName, remoteObjectKey, sha256, bytes };
    retained.push({ ...copy, ok: true });
    retainedBytes += bytes;
    targets.push({ ...copy, containerName, ...(projectId === '__system__' && id === 'cds-state-mongo' &&
      target.kind === 'mongo' && options.stateDatabase ? { stateDatabase: options.stateDatabase } : {}) });
  }
  // The legacy first run started 10 minutes after process start. Its next
  // interval was already ticking. Use the earlier bound, never completion+6h.
  const legacyDue = earliest + INFRA_BACKUP_INTERVAL_MS - options.startupDelay;
  const due = health.nextFullAt === undefined ? legacyDue : Math.min(isoMs(health.nextFullAt), legacyDue);
  if (!Number.isFinite(due)) return null;
  const retry = plan.targets.filter(t => retryIds.has(idOf(t)));
  if (pending.size || !retained.length || earliest > last ||
      due <= options.now + Math.max(1, retry.length) * 30 * 60_000) return null;
  return { due, completedAt, retry, retained, targets, retainedBytes };
}

// Link all attempts to the same startup round. If the durable read-back
// fails, finish only the HEADs already in progress and fall back to the
// original full schedule without trusting any remote result.
export class StartupAuditUnavailable extends Error {
  constructor() { super('启动备份核对缺少可回读的离机响应审计'); }
}
type InspectCopy = (fileName: string, copy: Receipt) => Promise<VerifiedRemoteBackup>;

export function startupInspector(options: {
  config: R2BackupConfig; store: ServerEventLogSink | null; roundId: string;
  instanceId?: string; repoRoot?: string; fetchImpl?: typeof fetch;
}): InspectCopy {
  const { config, roundId, store } = options;
  let blocked = false;
  let build: Promise<string | null> | undefined;
  const unavailable = () => { blocked = true; return new StartupAuditUnavailable(); };
  return async (fileName, copy) => {
    if (blocked) throw unavailable();
    const webBuildSha = await (build ??= options.repoRoot
      ? fs.readFile(path.join(options.repoRoot, 'cds/web/dist/.build-sha'), 'utf8')
        .then(v => /^[a-f0-9]{40}$/.test(v.trim()) ? v.trim() : null, () => null)
      : Promise.resolve(null));
    const scope = { projectId: copy.projectId, remoteProjectId: 'r2', businessRequestId: roundId,
      serviceId: copy.id, policy: 'startup-automatic-copy', dryRun: false, webBuildSha,
      instanceFingerprint: options.instanceId ? createHash('sha256').update(options.instanceId).digest('hex') : null };
    const audit = createExternalResponseAudit(store, scope, { source: 'infra-backup-r2',
      action: 'infra.backup.offsite.response', message: '启动时核对自动备份离机副本' });
    try { audit.assertAvailable(); } catch { throw unavailable(); }
    return inspectR2BackupObject({ config, fileName, fetchImpl: async (url, init) => {
      if (blocked) throw unavailable();
      const started = Date.now();
      let res: Response | undefined;
      let error: string | undefined;
      try {
        res = await (options.fetchImpl ?? fetch)(url, init);
        return res;
      } catch (err) {
        error = init?.signal?.aborted || (err instanceof Error && err.name === 'TimeoutError') ? 'head-timeout' : 'head-transport';
        throw err;
      } finally {
        const sizeText = res?.headers.get('content-length'), size = Number(sizeText);
        const digest = res?.headers.get('x-amz-meta-sha256')?.trim().toLowerCase();
        const validSize = Number.isSafeInteger(size) && size > 0, validHash = !!digest && /^[a-f0-9]{64}$/.test(digest);
        const quality = (v: string | null | undefined, valid: boolean) =>
          v == null ? 'missing' : v === '' ? 'empty' : !v.trim() ? 'blank' : valid ? 'valid' : 'invalid';
        const decision = !res ? 'no-response' : !res.ok ? 'offsite-http-error'
          : !validSize || !validHash ? 'invalid-metadata'
          : size !== copy.bytes || digest !== copy.sha256 ? 'offsite-copy-mismatch' : 'success';
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const receipt = audit.record({ peerId: 'r2', url: new URL(String(url)).origin, method: 'HEAD',
            startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs: 8000,
            responseReceived: !!res, httpStatus: res?.status ?? null, contentType: res?.headers.get('content-type') ?? null,
            upstreamRequestId: res?.headers.get('x-amz-request-id') ?? res?.headers.get('cf-ray') ?? null,
            parseState: res ? 'json' : 'no-response', text: res ? '' : undefined, error,
            json: res ? { size: validSize ? size : null, digest: validHash ? 'sha256:' + digest : null,
              code: 'size-' + quality(sizeText, validSize) + '/digest-' + quality(digest, validHash) } : undefined,
            localDecision: decision, secrets: [config.secretAccessKey, config.accessKeyId] });
          // A stalled event store cannot hold the backup schedule indefinitely.
          await Promise.race([receipt, new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(unavailable()), 5000);
          })]);
        } catch { throw unavailable(); }
        finally { if (deadline) clearTimeout(deadline); }
      }
    } });
  };
}

// A previous receipt alone does not prove that the current bucket has a
// copy. Recheck metadata in bounded parallel groups without reading a dump.
// If one object is missing, only its target must be added to the retry set.
async function checkOffsite(candidate: Candidate, plan: BackupPlan, inspect: InspectCopy) {
  const deadline = Date.now() + 20_000;
  const missing = new Set<string>();
  let cursor = 0;
  let fatal: StartupAuditUnavailable | undefined;
  const worker = async () => {
    while (!fatal && cursor < candidate.targets.length) {
      const target = candidate.targets[cursor++];
      if (Date.now() < deadline) {
        try {
          const copy = await inspect(target.fileName, target);
          if (copy.objectKey === target.remoteObjectKey && copy.bytes === target.bytes && copy.sha256 === target.sha256) continue;
        } catch (error) {
          if (error instanceof StartupAuditUnavailable) { fatal = error; return; }
          // Never propagate storage request details. A failed check cannot postpone this target.
        }
      }
      missing.add(idOf(target));
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, candidate.targets.length) }, worker));
  if (fatal) throw fatal;
  if (missing.size) {
    const restore = new Set([...missing, ...candidate.retry.map(idOf)]);
    candidate.retry = plan.targets.filter(target => restore.has(idOf(target)));
    candidate.targets = candidate.targets.filter(target => !missing.has(idOf(target)));
    candidate.retained = candidate.retained.filter(target => !missing.has(idOf(target)));
    candidate.retainedBytes = candidate.targets.reduce((sum, t) => sum + t.bytes, 0);
  }
}

async function latestRecord(directory: string, candidates: string[]): Promise<string | null> {
  let newest = -Infinity, match: string | null = null;
  for (const dir of candidates) {
    let file;
    try {
      file = await fs.open(path.join(dir, INFRA_BACKUP_HEALTH_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024 || info.nlink !== 1 ||
          (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022)) return null;
      const data = await file.readFile('utf8');
      const record: RecordOnDisk = JSON.parse(data);
      const at = isoMs(record.startupRetryAt ?? record.completedAt);
      if (!Number.isFinite(at) || at === newest) return null;
      if (at > newest) { newest = at; match = dir === directory ? data : null; }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    } finally { await file?.close(); }
  }
  return match;
}

export async function verifyBackupResume(input: {
  directory: string; candidates: string[]; plan: BackupPlan;
  startupDelay: number; prefix: string; stateDatabase?: string;
  retention: Pick<BackupRetentionService, 'confirmAutomaticCopies'>;
  current: () => boolean;
  onFallback?: (stage: 'health-record' | 'receipts-or-deadline' | 'plan-changed' | 'offsite' |
    'catalog' | 'health-changed' | 'deadline') => void;
  inspect: InspectCopy;
}): Promise<BackupResume | null> {
  const fallback = (stage: Parameters<NonNullable<typeof input.onFallback>>[0]) => {
    input.onFallback?.(stage);
    return null;
  };
  const record = await latestRecord(input.directory, input.candidates);
  if (!record) return fallback('health-record');
  const candidate = previousAutomaticCopies(input.plan, JSON.parse(record), { ...input, now: Date.now() });
  if (!candidate) return fallback('receipts-or-deadline');
  if (!input.current()) return fallback('plan-changed');
  await checkOffsite(candidate, input.plan, input.inspect);
  if (!candidate.targets.length) return fallback('offsite');
  if (!input.current()) return fallback('plan-changed');
  if (!await input.retention.confirmAutomaticCopies(input.directory, candidate.targets)) return fallback('catalog');
  if (await latestRecord(input.directory, input.candidates) !== record) return fallback('health-changed');
  if (!input.current()) return fallback('plan-changed');
  if (candidate.due <= Date.now() + Math.max(1, candidate.retry.length) * 30 * 60_000) return fallback('deadline');
  const { due, completedAt, retry, retained, retainedBytes } = candidate;
  // No export will write a new health record when everything is reusable.
  // Only replace the exact record just checked. Preserve every other field,
  // including previous failure/coverage data and the actual success times.
  const syncDeadline = async () => {
    if (retry.length) throw new Error('待补做目标仍未完成，不能单独更新时间');
    const nextFullAt = new Date(due).toISOString();
    const health = JSON.parse(record) as RecordOnDisk;
    if (health.nextFullAt === nextFullAt) return;
    const target = path.join(input.directory, INFRA_BACKUP_HEALTH_FILE);
    const tmp = target + '.' + randomUUID() + '.tmp';
    const file = await fs.open(tmp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ ...health, nextFullAt }) + '\n');
        await file.sync();
      } finally { await file.close(); }
      if (await latestRecord(input.directory, input.candidates) !== record || !input.current()) {
        throw new Error('核对期间备份健康记录或目标已变化，未改写原记录');
      }
      await fs.rename(tmp, target);
    } finally { await fs.rm(tmp, { force: true }); }
  };
  return { due, completedAt, retry, retained, retainedBytes, syncDeadline };
}

/** Advance the periodic timer only. Subsequent triggers remain independent
 * of export duration so the existing single-flight and liveness checks run. */
export function scheduleInfraBackups(run: () => void, startupDelay: number) {
  let due = Date.now() + INFRA_BACKUP_INTERVAL_MS;
  let firstAt = Date.now() + startupDelay;
  let stopped = false;
  const first = setTimeout(() => { firstAt = Infinity; run(); }, startupDelay);
  first.unref?.();
  const tick = () => {
    if (stopped) return;
    due = Date.now() + INFRA_BACKUP_INTERVAL_MS;
    periodic = setTimeout(tick, INFRA_BACKUP_INTERVAL_MS);
    periodic.unref?.();
    run();
  };
  let periodic = setTimeout(tick, INFRA_BACKUP_INTERVAL_MS);
  periodic.unref?.();
  return {
    next: () => Math.min(firstAt, due),
    advance(next: number) {
      if (stopped || !Number.isSafeInteger(next) || next <= Date.now() || next > due) return false;
      clearTimeout(periodic);
      due = next;
      periodic = setTimeout(tick, Math.max(1, due - Date.now()));
      periodic.unref?.();
      return true;
    },
    stop() { stopped = true; clearTimeout(first); clearTimeout(periodic); },
  };
}
