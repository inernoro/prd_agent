import type { Server } from 'node:http';

/** Current process only. Durations can overlap. No command lines, paths or request data. */
const timings = new Map<string, { durationMs: number; sinceProcessStartMs: number }>();

export function logStartupStage(stage: string, startedAt: number, endedAt = performance.now()): void {
  const sample = {
    durationMs: Math.max(0, Math.round(endedAt - startedAt)),
    // 并行恢复的分段在整批成功后才发布，保留实际结束时刻。
    sinceProcessStartMs: Math.max(0, Math.round(process.uptime() * 1000 - (performance.now() - endedAt))),
  };
  // Keep the first observation, including the original listen time on port retries.
  if (!timings.has(stage)) timings.set(stage, sample);
  console.log(`[startup-timing] ${JSON.stringify({ stage, ...sample })}`);
}

/** Launcher and Node use the same PID across exec. Only durations enter diagnostics. */
export function logLauncherStages(raw: string | undefined, origin = performance.timeOrigin): void {
  if (!raw || !/^\d{1,10}(:\d{10}[.,]\d{6}){3}$/.test(raw)) return;
  const [pid, start, install, synced] = raw.replaceAll(',', '.').split(':').map(Number);
  if (pid !== process.pid || !Number.isFinite(origin) || start > install || install > synced) return;
  const gap = origin - synced * 1000;
  if (gap < 0 || gap > 30_000 || synced - start > 300) return;
  logStartupStage('launcher-install', start * 1000 - origin, install * 1000 - origin);
  logStartupStage('launcher-sync', install * 1000 - origin, synced * 1000 - origin);
}

export function startupTimingSnapshot() {
  return Object.fromEntries(Array.from(timings, ([key, value]) => [key, { ...value }]));
}

/** Fork before restoring large state. Split Mongo starts with asynchronous I/O.
 * Synchronous JSON reads must not delay the IPC startup acknowledgements. */
export async function restoreWithPools<T>(options: {
  poolsStartedAt: number;
  splitMongo: boolean;
  warm: () => Promise<void>;
  restore: () => Promise<T>;
}): Promise<T> {
  const pools = options.warm().then(() => logStartupStage('execution-pools', options.poolsStartedAt));
  if (!options.splitMongo) await pools;
  const started = performance.now();
  const [, result] = await Promise.all([
    pools,
    options.restore().then(value => {
      logStartupStage('state-restore', started);
      return value;
    }),
  ]);
  logStartupStage('pools-and-state', options.poolsStartedAt);
  return result;
}

/** First HTTP exchange on the adopted socket, including synchronous handlers.
 * The helper socket is created just before the old server stops accepting.
 * Its filesystem timestamp is approximate and never participates in admission. */
export function watchFirstDashboardRequest(server: Server, parkedAt?: number): void {
  const adopted = performance.now();
  if (parkedAt !== undefined) {
    const elapsed = Date.now() - parkedAt;
    if (elapsed >= 0 && elapsed <= 45_000) logStartupStage('dashboard-park-to-adoption', adopted - elapsed);
  }
  server.prependOnceListener('request', (_req, res) => {
    const received = performance.now();
    const finish = () => {
      res.off('close', abort);
      logStartupStage('dashboard-first-finish', received);
    };
    const abort = () => {
      res.off('finish', finish);
      logStartupStage('dashboard-first-abort', received);
    };
    res.once('finish', finish);
    res.once('close', abort);
    logStartupStage('dashboard-first-request', adopted);
  });
}
