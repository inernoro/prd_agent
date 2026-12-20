import { createHash } from 'node:crypto';
import type { StateService } from './state.js';
import type { ReleaseLogEntry } from '../types.js';
import { isReleaseRunTerminal } from './release-retention.js';
import { RELEASE_MAX_LOGS, resolveReleaseFirstEventSeq } from './release-log-buffer.js';

export const RESTORE_LOGS = 'release.restore-logs';

type Plan = { releaseId: string; commitSha: string; targetId: string; startedAt: string; logs: ReleaseLogEntry[] };
type Batch = { projectId: string; windows: Plan[] };
type Args = Record<string, unknown>;

// Keep private bytes out of the approval file, responses, SSE, server logs and session grants.
// A restarted controller cannot execute a pending import. The caller retains the original evidence.
const staged = new Map<Args, string>();

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error('release log evidence mismatch');
}
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function row(entry: ReleaseLogEntry) {
  return [entry.seq, entry.at, entry.level, entry.message, entry.phase ?? null];
}
function check(state: StateService, batch: Batch) {
  valid(typeof batch.projectId === 'string' && batch.projectId.length > 0);
  valid(Array.isArray(batch.windows) && batch.windows.length > 0 && batch.windows.length <= 4);
  const seen = new Set<string>();
  return batch.windows.map(({ releaseId, commitSha, targetId, startedAt, logs }) => {
    valid(typeof releaseId === 'string' && /^rel_[a-f0-9]{16}$/.test(releaseId) && !seen.has(releaseId));
    valid(typeof commitSha === 'string' && /^[a-f0-9]{40}$/.test(commitSha) &&
      typeof targetId === 'string' && targetId.length > 0 && targetId === batch.windows[0].targetId);
    seen.add(releaseId);
    const run = state.getReleaseRun(releaseId);
    valid(run && run.releaseId === releaseId && run.projectId === batch.projectId &&
      run.startedAt === startedAt && run.targetId === targetId && run.commitSha === commitSha &&
      isReleaseRunTerminal(run.status) && run.finishedAt && Number.isSafeInteger(run.seq));
    valid(Array.isArray(logs) && logs.length === Math.min(run.seq, RELEASE_MAX_LOGS));
    // Require the whole bounded original and the exact surviving suffix. Never infer missing events.
    const extra = logs.length - run.logs.length;
    valid(extra > 0 && run.logs.length > 0);
    const first = run.seq - logs.length + 1;
    const boundary = resolveReleaseFirstEventSeq(run);
    valid(boundary === first + extra && (run.firstEventSeq == null || run.firstEventSeq === boundary));
    // Cancellation may be recorded before buffered output drains. The last retained row is
    // authoritative and is checked verbatim below, even when it follows finishedAt.
    const lastRetainedAt = run.logs[run.logs.length - 1].at;
    let at = run.startedAt;
    for (let i = 0; i < logs.length; i++) {
      const entry = logs[i];
      valid(entry && entry.seq === first + i && typeof entry.at === 'string' &&
        new Date(entry.at).toISOString() === entry.at && entry.at >= at && entry.at <= lastRetainedAt);
      valid(typeof entry.message === 'string' && ['info', 'warn', 'error'].includes(entry.level) &&
        (entry.phase == null || typeof entry.phase === 'string') &&
        Object.keys(entry).every(key => ['seq', 'level', 'at', 'phase', 'message'].includes(key)));
      if (i >= extra) valid(JSON.stringify(row(entry)) === JSON.stringify(row(run.logs[i - extra])));
      at = entry.at;
    }
    const proof = { releaseId, targetId, commitSha, startedAt, status: run.status, finishedAt: run.finishedAt,
      first, last: first + extra - 1, overlap: run.logs.length, digest: digest(JSON.stringify(logs.map(row))) };
    return { run, prefix: logs.slice(0, extra), proof };
  });
}
function summarize(batch: Batch, checked: ReturnType<typeof check>): Args {
  return { projectId: batch.projectId, missingLines: checked.reduce((n, item) => n + item.prefix.length, 0),
    windows: checked.map(item => item.proof) };
}

export function prepareLogRestore(state: StateService, args?: Args): Args {
  valid(staged.size < 4 && args);
  const serialized = JSON.stringify(args);
  valid(Buffer.byteLength(serialized) <= 512 * 1024);
  const batch = JSON.parse(serialized) as Batch;
  const summary = summarize(batch, check(state, batch));
  staged.set(summary, serialized);
  return summary;
}
export function forgetLogRestore(args?: Args): void {
  if (args) staged.delete(args);
}

export class ReleaseLogWriteUnconfirmed extends Error {}
export async function restoreReleaseLogs(state: StateService, args?: Args) {
  const serialized = args && staged.get(args);
  valid(serialized);
  forgetLogRestore(args);
  const batch = JSON.parse(serialized) as Batch;
  const changes = check(state, batch);
  valid(JSON.stringify(summarize(batch, changes)) === JSON.stringify(args));
  // Validate every row before touching any run. No await between the second check and the write.
  for (const { run, prefix } of changes) {
    run.logs = [...prefix, ...run.logs];
    run.firstEventSeq = resolveReleaseFirstEventSeq(run);
  }
  try {
    state.save([{ kind: 'global' }]);
    await state.flush();
    for (const { proof } of changes) {
      const current = state.getReleaseRun(proof.releaseId);
      valid(current && current.status === proof.status && current.firstEventSeq === proof.first &&
        digest(JSON.stringify(current.logs.map(row))) === proof.digest);
    }
  } catch {
    // Persistence acknowledgement may be lost. Never delete confirmed evidence or blindly retry.
    throw new ReleaseLogWriteUnconfirmed();
  }
  const lines = changes.reduce((n, item) => n + item.prefix.length, 0);
  return { summary: `已核对原有日志，补回 ${changes.length} 笔发布的 ${lines} 行记录。`,
    details: { runs: changes.length, lines, verified: true } };
}
