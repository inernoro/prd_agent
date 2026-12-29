import { lstat } from 'node:fs/promises';

/** Scheduled MySQL dump only. Never include paths, credentials, SQL or worker output. */
export interface ExportProgress {
  memoryStatus?: 'disabled' | 'sampled' | 'partial' | 'unavailable';
  memory?: import('./infra-backup-memory.js').MysqlExportMemory;
  elapsedMs?: number;
  observedBytes?: number;
  lastGrowthMs?: number;
  extended?: boolean;
  stopped?: 'no-progress' | 'absolute-limit';
}

const minute = 60_000;

/**
 * Retain the normal deadline unless the same regular output is still growing.
 * The independent executor timeout bounds the entire attempt, including queueing.
 * Abort asks the existing operation actor to reap its process group. Never race
 * that cleanup by returning while it can still write to the registered output.
 */
export async function runMysqlExport<T>(
  path: string, normalMs: number,
  run: (options: { timeout: number; signal: AbortSignal }) => Promise<T>,
  progress: ExportProgress,
  measureMemory = false,
): Promise<T> {
  // The executor may reject without returning stderr. Keep that path observable.
  progress.memoryStatus = measureMemory ? 'unavailable' : 'disabled';
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const maxMs = 2 * normalMs;
  const controller = new AbortController();
  let deadline = normalMs;
  let done = false, checking = false;
  let identity: { dev: number; ino: number } | undefined;
  const stop = () => {
    progress.stopped = deadline >= maxMs ? 'absolute-limit' : 'no-progress';
    controller.abort();
  };
  let expiry = setTimeout(stop, normalMs);
  expiry.unref();

  const check = async () => {
    if (checking || done || controller.signal.aborted) return;
    checking = true;
    const requested = elapsed();
    try {
      const stat = await lstat(path);
      const at = elapsed();
      if (done || controller.signal.aborted || at >= deadline || at - requested >= minute || !stat.isFile() ||
          !Number.isSafeInteger(stat.size) || stat.size < 0) return;
      if (!identity) {
        identity = { dev: stat.dev, ino: stat.ino };
        progress.observedBytes = stat.size;
        return;
      }
      if (identity.dev !== stat.dev || identity.ino !== stat.ino || stat.size <= (progress.observedBytes ?? 0)) return;
      progress.observedBytes = stat.size;
      progress.lastGrowthMs = Math.round(at);
      const next = Math.min(maxMs, at + 5 * minute);
      if (next > deadline) {
        deadline = next;
        clearTimeout(expiry);
        expiry = setTimeout(stop, Math.ceil(deadline - at));
        expiry.unref();
      }
    } catch {
      // An absent or unreadable sample earns no additional time.
    } finally { checking = false; }
  };
  const interval = setInterval(() => { void check(); }, minute);
  interval.unref();
  try {
    const result = await run({ timeout: maxMs, signal: controller.signal });
    if (controller.signal.aborted) throw new Error('导出已到达截止时间');
    return result;
  } catch (error) {
    // Preserve cleanup failures and other errors from the operation pool.
    const code = (error as {code?: string} | null)?.code;
    if (controller.signal.aborted && (!code || code === 'cancelled' || code === 'deadline')) {
      const why = progress.stopped === 'absolute-limit' ? '已到总时限' : '最近 5 分钟未证实文件继续增长';
      throw new Error(`MySQL 导出超时，${why}，已用 ${Math.round(elapsed() / 1000)} 秒。请核对导出负载和目录可用空间。`, { cause: error });
    }
    throw error;
  } finally {
    done = true;
    clearTimeout(expiry);
    clearInterval(interval);
    progress.elapsedMs = Math.round(elapsed());
    progress.extended = deadline > normalMs && progress.elapsedMs > normalMs;
  }
}
