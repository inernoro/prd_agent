import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDrawerPolling, type DrawerReadTask } from './useDrawerPolling';
import { ApiError, apiRequest } from '@/lib/api';

interface DrawerRead<T> {
  source: object;
  data?: T;
  updatedAt?: number;
  error?: string;
  discarded?: boolean;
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
export function useDrawerRead<T>(scope: object, url: string | null, pollMs = 0, first?: FirstDrawerRead<T>) {
  // 即使 A → B → A，第一轮 A 及其操作回调也不能落到第二轮 A。
  const source = useMemo(() => url ? { url, scope } : null, [url, scope]);
  const [result, setResult] = useState<DrawerRead<T>>();
  useEffect(() => {
    if (!source) setResult(undefined);
  }, [source]);

  const read = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!source) return;
    try {
      const data = await (first?.take(source.url, signal) ?? apiRequest<T>(source.url, { signal }));
      if (current()) setResult({ source, data, updatedAt: Date.now() });
    } catch (err) {
      if (!current()) return;
      const error = signal.aborted ? '读取超时，请重试。' : err instanceof Error ? err.message : String(err);
      // 权限被撤销或目标已不存在时，不再显示上一份敏感数据。
      const discard = err instanceof ApiError && [401, 403, 404].includes(err.status);
      setResult(previous => ({ ...(!discard && previous?.source === source ? previous : {}), source, error,
        ...(discard && { discarded: true }) }));
    }
  }, [source, first]);
  const refresh = useDrawerPolling(source ? read : null, pollMs);
  const current = result?.source === source ? result : undefined;
  return { data: current?.data, error: current?.error, updatedAt: current?.updatedAt, discarded: current?.discarded,
    pending: Boolean(source && !current), refresh };
}
