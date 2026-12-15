export type BoundedFlushResult = 'flushed' | 'failed' | 'timeout';

export async function waitForFlushWithTimeout(
  flush: () => Promise<void>,
  timeoutMs: number,
  onError?: (err: unknown) => void,
): Promise<BoundedFlushResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      flush().then(() => 'flushed' as const).catch((err) => {
        onError?.(err);
        return 'failed' as const;
      }),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 此时旧主控仍在服务，允许一次短暂的写入波动。交接进程的最终保存仍独立限时一秒。
export const SELF_UPDATE_CHECKPOINT_TIMEOUT_MS = 5000;
export function waitForSelfUpdateCheckpoint(flush: () => Promise<void>, onError?: (err: unknown) => void) {
  return waitForFlushWithTimeout(flush, SELF_UPDATE_CHECKPOINT_TIMEOUT_MS, onError);
}
