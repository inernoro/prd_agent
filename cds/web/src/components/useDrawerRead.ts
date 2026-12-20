import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDrawerPolling, type DrawerReadTask } from './useDrawerPolling';
import { ApiError, apiRequest } from '@/lib/api';

interface DrawerRead<T> {
  source: object;
  data?: T;
  updatedAt?: number;
  error?: string;
  discarded?: boolean;
  retrying?: 'timeout' | 'gateway';
  refreshing?: boolean;
}

/** Hand one user-requested GET to the opening drawer. Only the exact URL
 * in this visit can consume it, and only before the first poll is due. */
export function startDrawerRead<T>(url: string, maxAgeMs: number) {
  const controller = new AbortController();
  const started = performance.now();
  let request: Promise<T> | undefined = apiRequest<T>(url, { signal: controller.signal });
  // The network can finish before React mounts. The reader below receives
  // the original rejection, including 401/403/404 and the request ID.
  void request.catch(() => {});
  const discard = () => {
    window.clearTimeout(timer);
    if (!request) return;
    request = undefined;
    controller.abort();
  };
  const timer = window.setTimeout(discard, maxAgeMs);
  return {
    discard,
    take(path: string, signal: AbortSignal) {
      if (!request) return;
      if (signal.aborted || path !== url || performance.now() - started >= maxAgeMs) {
        discard();
        return;
      }
      const result = request;
      request = undefined;
      window.clearTimeout(timer);
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      return result.finally(() => signal.removeEventListener('abort', abort));
    },
  };
}

export type FirstDrawerRead<T> = ReturnType<typeof startDrawerRead<T>>;

/** 每个数据源独立提交。隐藏页签传 null，取消在途 GET 并立即隔离旧数据。 */
export function useDrawerRead<T>(scope: object, url: string | null, schedule: number | SnapshotReader<T> = 0, first?: FirstDrawerRead<T>) {
  // 即使 A → B → A，第一轮 A 及其操作回调也不能落到第二轮 A。
  const source = useMemo(() => url ? { url, scope } : null, [url, scope]);
  const [result, setResult] = useState<DrawerRead<T>>();
  useEffect(() => {
    if (!source) setResult(undefined);
  }, [source]);

  const read = useCallback<DrawerReadTask>(async (signal, current, manual) => {
    if (!source) return;
    try {
      if (manual && typeof schedule === 'function') {
        setResult(previous => previous?.source === source && previous.data !== undefined
          ? { source, data: previous.data, updatedAt: previous.updatedAt, refreshing: true } : undefined);
      }
      const data = await (typeof schedule === 'function'
        ? schedule(source.url, signal, manual ? undefined : retrying => {
            if (current()) setResult({ source, retrying });
          })
        : first?.take(source.url, signal) ?? apiRequest<T>(source.url, { signal }));
      if (current()) setResult({ source, data, updatedAt: Date.now() });
    } catch (err) {
      if (!current()) return;
      const error = signal.aborted
        ? typeof schedule === 'function' ? '15 秒内未读取到数据。可点击刷新重新读取。' : '读取超时，请重试。'
        : err instanceof Error ? err.message : String(err);
      // 权限被撤销或目标已不存在时，不再显示上一份敏感数据。
      const discard = err instanceof ApiError && [401, 403, 404].includes(err.status);
      setResult(previous => ({ ...(!discard && previous?.source === source ? previous : {}), source, error, retrying: undefined, refreshing: false,
        ...(discard && { discarded: true }) }));
    }
  }, [source, first, schedule]);
  const refresh = useDrawerPolling(source ? read : null, typeof schedule === 'number' ? schedule : 0);
  const current = result?.source === source ? result : undefined;
  return { data: current?.data, error: current?.error, updatedAt: current?.updatedAt, discarded: current?.discarded,
    pending: Boolean(source && (!current || current.retrying || current.refreshing)), retrying: current?.retrying, refresh };
}

type SnapshotReader<T> = (url: string, signal: AbortSignal, onRetry?: (reason: 'timeout' | 'gateway') => void) => Promise<T>;
