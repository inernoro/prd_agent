import type { Server } from 'node:http';

/** Current process only. Durations can overlap. No command lines, paths or request data. */
const timings = new Map<string, { durationMs: number; sinceProcessStartMs: number }>();

export function logStartupStage(stage: string, startedAt: number): void {
  const sample = {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    sinceProcessStartMs: Math.round(process.uptime() * 1000),
  };
  // Keep the first observation, including the original listen time on port retries.
  if (!timings.has(stage)) timings.set(stage, sample);
  console.log(`[startup-timing] ${JSON.stringify({ stage, ...sample })}`);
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
  /** Only overlap independent reads with asynchronous split storage, after IPC is ready. */
  prefetchAfterWarm?: () => Promise<void>;
  restore: () => Promise<T>;
}): Promise<T> {
  const pools = options.warm().then(() => {
    logStartupStage('execution-pools', options.poolsStartedAt);
    if (options.splitMongo) return options.prefetchAfterWarm?.();
  });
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
