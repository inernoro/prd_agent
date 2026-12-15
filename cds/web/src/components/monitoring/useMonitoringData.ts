/*
 * useMonitoringData — shared fetching hook for the tabbed MonitoringDialog.
 *
 * Pulls host stats + executors + cluster status (system/host level) every ~15s
 * while `enabled` is true, plus optional project-scoped activity logs when a
 * projectId is supplied. Polling stops when `enabled` flips false (dialog
 * closed). Mirrors ClusterTab's GET /api/host-stats + GET /api/executors
 * patterns; transient (Cloudflare-edge) errors are swallowed to keep the last
 * known good snapshot.
 */
import { useCallback, useState } from 'react';
import { useDrawerPolling, type DrawerReadTask } from '../useDrawerPolling';

import { apiRequest, ApiError } from '@/lib/api';
import { normalizeHostStats, type NormalizedHostStats } from '@/lib/host-stats';
import type { ClusterStatus, ExecutorNode, ExecutorsResponse } from '@/pages/cds-settings/types';

const POLL_INTERVAL_MS = 15_000;

export interface MonitoringActivityLog {
  id: string;
  at: string;
  type: string;
  branchId?: string;
  branchName?: string;
  actor?: string;
  note?: string;
  resourceId?: string;
  resourceName?: string;
  result?: 'success' | 'failed' | 'pending';
}

export interface PerfWarning {
  level: 'critical' | 'warning';
  code: string;
  message: string;
}

export interface PerfBuild {
  projectId: string;
  name: string;
  sourceMedianMs: number | null;
  sourceSamples: number;
  releaseMedianMs: number | null;
  releaseSamples: number;
}

export interface PerfHealth {
  host: { loadAvg1: number; loadAvg5: number; loadAvg15: number; cores: number; loadPercent: number; memPercent: number };
  containers: { running: number };
  scheduler: { wired: boolean; enabled: boolean; maxHotBranches: number; idleTTLSeconds: number; hotCount: number };
  build: PerfBuild[];
  warnings: PerfWarning[];
  generatedAt: string;
}

export interface MonitoringSnapshot {
  host: NormalizedHostStats;
  executors: ExecutorNode[];
  cluster: ClusterStatus;
  /** Sum of runningContainers across all executor nodes. */
  totalContainers: number;
  /** 运维健康观测（GET /api/cds-system/perf-health）。旧版 CDS 无此端点时为 null。 */
  health: PerfHealth | null;
}

export type MonitoringState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: MonitoringSnapshot };

export type MonitoringActivityState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; logs: MonitoringActivityLog[] };

export function useMonitoringData(enabled: boolean, projectId?: string): {
  state: MonitoringState;
  activity: MonitoringActivityState;
  reload: () => Promise<void>;
} {
  const [state, setState] = useState<MonitoringState>({ status: 'loading' });
  const [activity, setActivity] = useState<{ project: string; result: MonitoringActivityState }>();

  const loadHost = useCallback<DrawerReadTask>(async (signal, current) => {
    try {
      const [clusterRaw, executorsRes, hostRaw, healthRaw] = await Promise.all([
        apiRequest<ClusterStatus>('/api/cluster/status', { signal }),
        apiRequest<ExecutorsResponse>('/api/executors', { signal }),
        apiRequest<unknown>('/api/host-stats', { signal, headers: { 'X-CDS-Poll': 'true' } }),
        apiRequest<PerfHealth>('/api/cds-system/perf-health', { signal }).catch(() => null),
      ]);
      if (!current()) return;
      const host = normalizeHostStats(hostRaw);
      if (!host) throw new Error('主机状态返回格式异常');
      const executors = executorsRes.executors || [];
      const totalContainers = executors.reduce(
        (sum, node) => sum + (node.runningContainers || 0),
        0,
      );
      setState({ status: 'ok', data: { host, executors, cluster: clusterRaw, totalContainers, health: healthRaw } });
    } catch (err: unknown) {
      if (!current()) return;
      // transient (Cloudflare 边缘抖动) 静默,保留上次 ok 状态。
      if (err instanceof ApiError && err.transient) return;
      setState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, []);

  const loadActivity = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!projectId) return;
    try {
      const res = await apiRequest<{ logs: MonitoringActivityLog[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/activity-logs?limit=50`, { signal },
      );
      if (current()) setActivity({ project: projectId, result: { status: 'ok', logs: res.logs || [] } });
    } catch (err: unknown) {
      if (!current() || (err instanceof ApiError && err.transient)) return;
      setActivity({ project: projectId, result: { status: 'error', message: err instanceof ApiError ? err.message : String(err) } });
    }
  }, [projectId]);

  const refreshHost = useDrawerPolling(enabled ? loadHost : null, POLL_INTERVAL_MS);
  const refreshActivity = useDrawerPolling(enabled && projectId ? loadActivity : null, POLL_INTERVAL_MS);
  const reload = useCallback(async () => {
    await Promise.all([refreshHost(), refreshActivity()]);
  }, [refreshActivity, refreshHost]);

  return { state, activity: activity && activity.project === projectId ? activity.result : { status: 'idle' }, reload };
}
