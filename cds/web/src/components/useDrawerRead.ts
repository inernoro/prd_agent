import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDrawerPolling, type DrawerReadTask } from './useDrawerPolling';
import { ApiError, apiRequest } from '@/lib/api';

interface DrawerRead<T> {
  source: object;
  data?: T;
  updatedAt?: number;
  error?: string;
}

/** 每个数据源独立提交。隐藏页签传 null，取消在途 GET 并立即隔离旧数据。 */
export function useDrawerRead<T>(scope: object, url: string | null, pollMs = 0) {
  // 即使 A → B → A，第一轮 A 及其操作回调也不能落到第二轮 A。
  const source = useMemo(() => url ? { url, scope } : null, [url, scope]);
  const [result, setResult] = useState<DrawerRead<T>>();
  useEffect(() => {
    if (!source) setResult(undefined);
  }, [source]);

  const read = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!source) return;
    try {
      const data = await apiRequest<T>(source.url, { signal });
      if (current()) setResult({ source, data, updatedAt: Date.now() });
    } catch (err) {
      if (!current()) return;
      const error = signal.aborted ? '读取超时，请重试。' : err instanceof Error ? err.message : String(err);
      // 权限被撤销或目标已不存在时，不再显示上一份敏感数据。
      const discard = err instanceof ApiError && [401, 403, 404].includes(err.status);
      setResult(previous => ({ ...(!discard && previous?.source === source ? previous : {}), source, error }));
    }
  }, [source]);
  const refresh = useDrawerPolling(source ? read : null, pollMs);
  const current = result?.source === source ? result : undefined;
  return { data: current?.data, error: current?.error, updatedAt: current?.updatedAt, pending: Boolean(source && !current), refresh };
}
