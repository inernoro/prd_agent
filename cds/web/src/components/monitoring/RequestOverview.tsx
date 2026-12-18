import { useCallback, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { apiRequest, ApiError } from '@/lib/api';
import { MetricTile } from '@/pages/cds-settings/components';
import { formatDuration } from './metrics';
import { useDrawerPolling, type DrawerReadTask } from '../useDrawerPolling';

interface SlowHttpEndpoint {
  endpoint: string;
  method: string;
  requestKind?: HttpRequestKind;
  count: number;
  errorCount: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  slowest: {
    ts: string;
    requestId: string;
    status: number;
    durationMs: number;
    path: string;
    branchId?: string | null;
    profileId?: string | null;
  };
}

type HttpRequestKind = 'user-traffic' | 'control-plane' | 'deploy' | 'container-op' | 'polling' | 'sse';

interface ActiveHttpRequest {
  id: string;
  startedAt: string;
  ageMs: number;
  layer: 'master' | 'master-proxy' | 'forwarder';
  requestKind: HttpRequestKind;
  requestId: string;
  method: string;
  host?: string;
  path: string;
  branchId?: string | null;
  profileId?: string | null;
  upstream?: string | null;
}

interface PerfOverviewResponse {
  ok: boolean;
  disabled?: boolean;
  sampleSize: number;
  durationSampleSize?: number;
  noiseCount?: number;
  total?: number;
  window?: {
    newest?: string | null;
    oldest?: string | null;
  };
  endpoints?: SlowHttpEndpoint[];
  slowEndpoints?: SlowHttpEndpoint[];
  slowByKind?: {
    userTraffic?: SlowHttpEndpoint[];
    controlPlane?: SlowHttpEndpoint[];
    deploy?: SlowHttpEndpoint[];
    containerOp?: SlowHttpEndpoint[];
    polling?: SlowHttpEndpoint[];
    sse?: SlowHttpEndpoint[];
  };
  activeRequests?: ActiveHttpRequest[];
  activeSummary?: {
    total: number;
    over10s: number;
    over30s: number;
    over60s: number;
    byKind: Record<HttpRequestKind, number>;
  };
  message?: string;
}

type SlowHttpState =
  | { status: 'idle' | 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: PerfOverviewResponse };

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return formatDuration(ms);
}

function requestKindLabel(kind?: HttpRequestKind): string {
  switch (kind) {
    case 'user-traffic': return '用户访问';
    case 'control-plane': return '控制面';
    case 'deploy': return '部署';
    case 'container-op': return '容器操作';
    case 'polling': return '轮询';
    case 'sse': return '长连接';
    default: return '未分类';
  }
}

function requestKindTone(kind?: HttpRequestKind): string {
  switch (kind) {
    case 'user-traffic': return 'border-ok/30 bg-ok-soft text-ok';
    case 'deploy': return 'border-warn/30 bg-warn-soft text-warn';
    case 'container-op': return 'border-warn/30 bg-warn-soft text-warn';
    case 'control-plane': return 'border-info/30 bg-info-soft text-info';
    case 'polling': return 'border-muted-foreground/20 bg-muted/30 text-muted-foreground';
    case 'sse': return 'border-violet-500/30 bg-violet-500/10 text-violet-700';
    default: return 'border-border bg-muted/30 text-muted-foreground';
  }
}

// Only the selected tab mounts. Leaving it cancels the expensive request and
// invalidates its result even when a transport ignores cancellation.
export default function RequestOverview() {
  const [slowHttpState, setSlowHttpState] = useState<SlowHttpState>({ status: 'idle' });
  const read = useCallback<DrawerReadTask>(async (signal, current) => {
    setSlowHttpState(previous => previous.status === 'ok' ? previous : { status: 'loading' });
    try {
      const data = await apiRequest<PerfOverviewResponse>('/api/perf/overview?sample=1000&top=8', {
        headers: { 'X-CDS-Poll': 'true' },
        signal,
      });
      if (current() && !signal.aborted) setSlowHttpState({ status: 'ok', data });
    } catch (err) {
      if (!current()) return;
      const message = signal.aborted ? '读取请求观测超时，请刷新重试。' : err instanceof ApiError ? err.message : '请求观测暂时不可用，请刷新重试。';
      setSlowHttpState({ status: 'error', message });
    }
  }, []);
  const refreshSlowHttp = useDrawerPolling(read, 30_000);
  const slowHttpData = slowHttpState.status === 'ok' ? slowHttpState.data : null;
  const activeHttpRequests = slowHttpData?.activeRequests || [];
  const slowHttpSections = [
    { key: 'userTraffic', title: '用户访问慢榜', items: slowHttpData?.slowByKind?.userTraffic || [] },
    { key: 'controlPlane', title: '控制面慢榜', items: slowHttpData?.slowByKind?.controlPlane || [] },
    { key: 'deploy', title: '部署慢榜', items: slowHttpData?.slowByKind?.deploy || [] },
    { key: 'containerOp', title: '容器操作慢榜', items: slowHttpData?.slowByKind?.containerOp || [] },
  ];

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">请求观测</h2>
          <div className="mt-1 text-xs text-muted-foreground">正在运行请求和已完成慢榜分开统计</div>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="icon" onClick={() => void refreshSlowHttp()} title="刷新请求观测">
            <RefreshCw />
          </Button>
          <Gauge className="h-4 w-4 text-muted-foreground" />
        </div>
      </div>
      {slowHttpState.status === 'idle' || slowHttpState.status === 'loading' ? (
        <ContentLoading label="读取 HTTP 耗时样本" variant="table" />
      ) : slowHttpState.status === 'error' ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-3 text-xs text-destructive">
          {slowHttpState.message}
        </div>
      ) : slowHttpData?.disabled ? (
        <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          {slowHttpData.message || 'HTTP 持久化日志未启用'}
        </div>
      ) : !slowHttpData ? (
        <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          暂无 HTTP 耗时样本。
        </div>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-3 gap-2">
            <MetricTile label="样本" value={`${slowHttpData.sampleSize}`} />
            <MetricTile label="耗时样本" value={`${slowHttpData.durationSampleSize ?? slowHttpData.sampleSize}`} />
            <MetricTile label="运行中" value={`${slowHttpData.activeSummary?.total ?? activeHttpRequests.length}`} />
          </div>
          <div className="rounded-md border border-border bg-muted/15 px-2.5 py-2 text-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-medium">正在运行长请求</span>
              <span className="text-muted-foreground">
                10s+ {slowHttpData.activeSummary?.over10s ?? 0} / 30s+ {slowHttpData.activeSummary?.over30s ?? 0} / 60s+ {slowHttpData.activeSummary?.over60s ?? 0}
              </span>
            </div>
            {activeHttpRequests.length === 0 ? (
              <div className="rounded border border-dashed border-border px-2 py-2 text-muted-foreground">当前没有运行中的 HTTP 请求。</div>
            ) : (
              <div className="max-h-32 space-y-1 overflow-y-auto pr-1">
                {activeHttpRequests.slice(0, 8).map((item) => (
                  <div key={item.id} className="flex items-center gap-2 rounded border border-border bg-background/60 px-2 py-1.5">
                    <span className={`rounded border px-1.5 py-0.5 ${requestKindTone(item.requestKind)}`}>{requestKindLabel(item.requestKind)}</span>
                    <span className="rounded border border-border px-1.5 py-0.5 font-mono">{item.method}</span>
                    <code className="min-w-0 flex-1 truncate font-mono" title={`${item.host || ''}${item.path}`}>{item.path}</code>
                    <span className="font-mono text-warn">{formatLatency(item.ageMs)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {slowHttpSections.map((section) => (
              <div key={section.key} className="rounded-md border border-border bg-muted/10 px-2.5 py-2 text-xs">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-medium">{section.title}</span>
                  <span className="text-muted-foreground">{section.items.length} 个端点</span>
                </div>
                {section.items.length === 0 ? (
                  <div className="rounded border border-dashed border-border px-2 py-2 text-muted-foreground">暂无样本。</div>
                ) : (
                  <div className="space-y-1.5">
                    {section.items.slice(0, 5).map((item, index) => (
                      <div key={`${section.key}:${item.method}:${item.endpoint}`} className="rounded border border-border bg-background/60 px-2 py-1.5">
                        <div className="flex items-center gap-2">
                          <span className="w-5 text-right font-mono text-muted-foreground">#{index + 1}</span>
                          <span className={`rounded border px-1.5 py-0.5 ${requestKindTone(item.requestKind)}`}>{requestKindLabel(item.requestKind)}</span>
                          <span className="rounded border border-border px-1.5 py-0.5 font-mono">{item.method}</span>
                          <code className="min-w-0 flex-1 truncate font-mono" title={`${item.method} ${item.endpoint}`}>
                            {item.endpoint}
                          </code>
                          <span className="font-mono text-warn">{formatLatency(item.p95Ms)}</span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-2 text-muted-foreground">
                          <span>count {item.count}</span>
                          <span>avg {formatLatency(item.avgMs)}</span>
                          <span>max {formatLatency(item.maxMs)}</span>
                          {item.errorCount > 0 ? <span className="text-destructive">error {item.errorCount}</span> : null}
                          <span className="ml-auto font-mono">requestId {item.slowest.requestId}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
