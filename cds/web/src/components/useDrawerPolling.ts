import { useCallback, useEffect, useRef } from 'react';

export type DrawerReadTask = (signal: AbortSignal, current: () => boolean, manual?: boolean) => Promise<void>;

/** 每个数据源各自限一个自动读取。切换分支、权限或页签时取消旧读并隔离迟到响应。 */
export function useDrawerPolling(read: DrawerReadTask | null, pollMs: number) {
  const active = useRef<{ read: DrawerReadTask; refresh: () => Promise<void> }>();
  const refresh = useCallback(async () => {
    const current = active.current;
    if (current && current.read === read) await current.refresh();
  }, [read]);

  useEffect(() => {
    if (!read) return;
    const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    // 只暂停 HTTP/1.x 后台定时源。一次性查询、显式刷新和写后回读不依赖标签可见性。
    const pauseInBackground = pollMs > 0 && navigation?.nextHopProtocol?.startsWith('http/1.');
    let paused = Boolean(pauseInBackground && document.hidden);
    let request: { controller: AbortController; manual: boolean; timeout: number } | undefined;
    let timer: number | undefined;

    const cancel = () => {
      const previous = request;
      request = undefined;
      if (previous) {
        window.clearTimeout(previous.timeout);
        previous.controller.abort();
      }
    };
    const reload = async (manual: boolean) => {
      if (!manual && (paused || request)) return;
      cancel();
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      request = { controller, manual, timeout };
      const current = () => request?.controller === controller;
      try {
        await read(controller.signal, current, manual);
      } finally {
        window.clearTimeout(timeout);
        if (current()) request = undefined;
      }
    };
    const start = () => {
      void reload(false);
      if (pollMs) timer = window.setInterval(() => void reload(false), pollMs);
    };
    const visibility = () => {
      if (paused === document.hidden) return;
      paused = document.hidden;
      if (paused) {
        window.clearInterval(timer);
        if (!request?.manual) cancel();
      } else {
        start();
      }
    };
    active.current = { read, refresh: () => reload(true) };
    if (pauseInBackground) document.addEventListener('visibilitychange', visibility);
    if (!paused) start();
    return () => {
      if (pauseInBackground) document.removeEventListener('visibilitychange', visibility);
      window.clearInterval(timer);
      active.current = undefined;
      cancel();
    };
  }, [read, pollMs]);
  return refresh;
}
