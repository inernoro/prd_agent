import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const active = useRef<{ source: object; reload: () => Promise<void> }>();
  const refresh = useCallback(async () => {
    const current = active.current;
    if (current && current.source === source) await current.reload();
  }, [source]);

  useEffect(() => {
    if (!source) {
      setResult(undefined);
      return;
    }
    let request: AbortController | undefined;
    const reload = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      try {
        const data = await apiRequest<T>(source.url, { signal: controller.signal });
        if (request === controller) setResult({ source, data, updatedAt: Date.now() });
      } catch (err) {
        if (request !== controller) return;
        const error = controller.signal.aborted ? '读取超时，请重试。' : err instanceof Error ? err.message : String(err);
        // 权限被撤销或目标已不存在时，不再显示上一份敏感数据。
        const discard = err instanceof ApiError && [401, 403, 404].includes(err.status);
        setResult(previous => ({ ...(!discard && previous?.source === source ? previous : {}), source, error }));
      } finally {
        window.clearTimeout(timeout);
        if (request === controller) request = undefined;
      }
    };
    active.current = { source, reload };
    void reload();
    // 自动刷新不打断慢请求，手动刷新和写操作后重读则替换旧请求。
    const timer = pollMs ? window.setInterval(() => { if (!request) void reload(); }, pollMs) : undefined;
    return () => {
      window.clearInterval(timer);
      active.current = undefined;
      request?.abort();
      request = undefined;
    };
  }, [source, pollMs]);

  const current = result?.source === source ? result : undefined;
  return { data: current?.data, error: current?.error, updatedAt: current?.updatedAt, pending: Boolean(source && !current), refresh };
}
