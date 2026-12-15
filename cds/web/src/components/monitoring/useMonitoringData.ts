import { useCallback, useEffect, useRef, useState } from 'react';
import { useDrawerPolling, type DrawerReadTask } from '../useDrawerPolling';
import { apiRequest, ApiError } from '@/lib/api';

export interface PerfBuild {
  projectId: string; name: string;
  sourceMedianMs: number | null; sourceSamples: number;
  releaseMedianMs: number | null; releaseSamples: number;
}
export interface PerfWarning { level: "critical" | "warning"; code: string; message: string }
export interface PerfHealth {
  host: { loadAvg1: number; loadAvg5: number; loadAvg15: number; cores: number; loadPercent: number; memPercent: number;
    totalMB?: number; freeMB?: number; uptimeSeconds?: number };
  containers: { running: number };
  scheduler: { wired: boolean; enabled: boolean; maxHotBranches: number; idleTTLSeconds: number; hotCount: number;
    memoryCapacity?: {usedMB:number;limitMB:number} | null };
  build: PerfBuild[];
  buildGate?: {active:number;queued:number;max:number;load:{saturated:boolean}};
  eventLoop?: {current:{samples:number;p99Ms:number}};
  warnings: PerfWarning[];
  generatedAt: string;
}
export const historyBase = '/api/cds-system/diagnostics/ops-';
export type ReadResult<T> = { url: string; value?: T; issue?: string; at?: number };

/** Each feed owns a timeout and cancellation. Never relabel another project's last good data. */
export function useOpsRead<T>(url: string | undefined, refresh: number, interval = 15_000, takeInitial?: (signal:AbortSignal) => Promise<T> | undefined) {
  const [visible,setVisible] = useState(() => !document.hidden);
  const [result,setResult] = useState<ReadResult<T>>();
  const lastRefresh = useRef(refresh);
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange',change);
    return () => document.removeEventListener('visibilitychange',change);
  },[]);
  const read = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!url) return;
    try {
      const value = await (takeInitial?.(signal) ?? apiRequest<T>(url, {signal}));
      if (current() && !signal.aborted) setResult({ url, value, at: Date.now() });
    } catch (err) {
      if (!current()) return;
      const denied = err instanceof ApiError && (err.status === 403 || err.status === 401);
      const issue = denied ? '需要系统所有者权限' : '暂时无法读取，稍后可刷新重试';
      setResult(old => !denied && old?.url === url ? {...old, issue} : { url, issue });
    }
  }, [url, takeInitial]);
  const reload = useDrawerPolling(visible && url ? read : null, interval);
  useEffect(() => {
    if (lastRefresh.current !== refresh) { lastRefresh.current = refresh; void reload(); }
  }, [refresh, reload]);
  return result?.url === url ? result : undefined;
}
