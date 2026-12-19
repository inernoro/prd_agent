import { formatRelativeTime } from './time';
import { RefreshCw } from 'lucide-react';
import { useState, useCallback, useEffect, useRef } from 'react';
import { apiRequest } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { ErrorBlock, LoadingBlock } from '@/pages/cds-settings/components';
import { ARTIFACT_VERIFICATION_SOURCE, type ArtifactVerificationEventDetails } from '../../../../src/shared/artifact-verification-metrics.js';
import { ARTIFACT_VERIFICATION_DAY_MS, ARTIFACT_VERIFICATION_SAMPLE_LIMIT,
  ArtifactVerificationLogDetails, ArtifactVerificationMetrics } from './ArtifactVerificationMetrics';
interface ServerEvent {
  _id: string;
  ts: string;
  category: 'container' | 'docker' | 'system';
  severity: 'info' | 'warn' | 'error';
  source: string;
  requestId?: string | null;
  action: string;
  message?: string;
  branchId?: string | null;
  profileId?: string | null;
  commitSha?: string | null;
  status?: string | null;
  details?: ArtifactVerificationEventDetails;
}

type LogCenterState =
  | { status: 'loading' }
  | { status: 'disabled'; message: string }
  | { status: 'error'; message: string }
  | { status: 'ok'; events: ServerEvent[]; observedAt: number };

const LOG_SEVERITY_FILTERS: Array<{ value: '' | 'warn' | 'error'; label: string }> = [
  { value: '', label: '全部' },
  { value: 'warn', label: '警告及以上' },
  { value: 'error', label: '仅错误' },
];

export default function LogCenterTab({ projectId, refresh }: { projectId?: string; refresh:number }): JSX.Element {
  const [minSeverity, setMinSeverity] = useState<'' | 'warn' | 'error'>('');
  const [source, setSource] = useState('');
  const artifactOnly = source === ARTIFACT_VERIFICATION_SOURCE;
  const [state, setState] = useState<LogCenterState>({ status: 'loading' });
  const activeRead = useRef<AbortController | null>(null);

  const load = useCallback(async (preserve = false) => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    const { signal } = controller;
    if (!preserve) setState({ status: 'loading' });
    try {
      const observedAt = Date.now();
      const qs = new URLSearchParams({ limit: artifactOnly ? String(ARTIFACT_VERIFICATION_SAMPLE_LIMIT) : '200' });
      if (projectId) qs.set('projectId', projectId);
      if (source) qs.set('source', source);
      if (artifactOnly) {
        qs.set('source', ARTIFACT_VERIFICATION_SOURCE);
        qs.set('since', new Date(observedAt - 2 * ARTIFACT_VERIFICATION_DAY_MS).toISOString());
      } else if (minSeverity) qs.set('minSeverity', minSeverity);
      const res = await apiRequest<{ ok: boolean; disabled?: boolean; message?: string; events: ServerEvent[] }>(
        `/api/server-events?${qs.toString()}`, { signal },
      );
      if (signal.aborted) return;
      if (res.disabled) {
        setState({ status: 'disabled', message: res.message || '服务器事件日志未启用' });
        return;
      }
      setState({ status: 'ok', events: res.events || [], observedAt });
    } catch (err) {
      if (signal.aborted) return;
      setState({ status: 'error', message: '未能读取系统事件，请稍后刷新重试。' });
    } finally {
      if (activeRead.current === controller) activeRead.current = null;
    }
  }, [projectId, minSeverity, artifactOnly, source]);

  useEffect(() => {
    void load();
    const timer = artifactOnly ? window.setInterval(() => {
      if (!document.hidden && !activeRead.current) void load(true);
    }, 30_000) : undefined;
    return () => {
      activeRead.current?.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [load, artifactOnly, refresh]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">
          权威系统事件日志（容器 / docker / 系统）{projectId ? ' · 本项目' : ' · 全实例'}。
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button type="button" variant={artifactOnly ? 'default' : 'outline'} size="sm" aria-pressed={artifactOnly}
            onClick={() => setSource(artifactOnly ? '' : ARTIFACT_VERIFICATION_SOURCE)}>镜像核验</Button>
          {([['preview-retention', '资源回收'], ['api-incidents', '接口异常']] as const).map(([key, label]) => (
            <Button key={key} type="button" size="sm" variant={source === key ? 'default' : 'outline'}
              aria-pressed={source === key} onClick={() => setSource(source === key ? '' : key)}>{label}</Button>
          ))}
          {!artifactOnly && LOG_SEVERITY_FILTERS.map((f) => (
            <button
              key={f.value || 'all'}
              type="button"
              onClick={() => setMinSeverity(f.value)}
              className={`rounded-md border px-2 py-1 text-xs ${
                minSeverity === f.value
                  ? 'border-primary/45 bg-primary/10 text-primary'
                  : 'border-[hsl(var(--hairline))] text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'
              }`}
            >
              {f.label}
            </button>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw />
            刷新
          </Button>
        </div>
      </div>
      {state.status === 'loading' ? <LoadingBlock label="加载系统事件日志" /> : null}
      {state.status === 'error' ? <ErrorBlock message={state.message} /> : null}
      {state.status === 'disabled' ? (
        <div className="rounded-md border border-warn/30 bg-warn-soft px-4 py-3 text-sm text-warn">
          {state.message}
        </div>
      ) : null}
      {state.status === 'ok' ? (
        state.events.length === 0 ? (
          <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] px-4 py-10 text-center text-sm text-muted-foreground">
            {artifactOnly ? '最近 48 小时暂无镜像核验样本。' : '暂无匹配的系统事件。'}
          </div>
        ) : (
          <>
            {artifactOnly ? <ArtifactVerificationMetrics events={state.events} now={state.observedAt} /> : null}
            <ul className="space-y-1.5">
              {(artifactOnly ? state.events.slice(0, 40) : state.events).map((ev) => <LogRow key={ev._id} ev={ev} />)}
            </ul>
          </>
        )
      ) : null}
    </div>
  );
}

function LogRow({ ev }: { ev: ServerEvent }): JSX.Element {
  const sevClass = ev.severity === 'error'
    ? 'border-destructive/30 bg-destructive/10 text-destructive'
    : ev.severity === 'warn'
      ? 'border-warn/30 bg-warn-soft text-warn'
      : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground';
  const sevLabel = ev.severity === 'error' ? '错误' : ev.severity === 'warn' ? '警告' : '信息';
  return (
    <li className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-3 py-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={`rounded border px-1.5 py-0.5 ${sevClass}`}>{sevLabel}</span>
        <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-muted-foreground">
          {ev.category}
        </span>
        <span className="font-medium text-foreground/80">{ev.source}</span>
        <span className="text-muted-foreground">/ {ev.action}</span>
        {ev.source === 'api-incidents' && ev.requestId ? <code>请求 {ev.requestId}</code> : null}
        {ev.branchId ? <span className="truncate font-mono text-muted-foreground/80">{ev.branchId}</span> : null}
        {ev.source === ARTIFACT_VERIFICATION_SOURCE && ev.profileId ? <span className="break-all">{ev.profileId}</span> : null}
        <span className="ml-auto shrink-0 text-muted-foreground/65">{formatRelativeTime(ev.ts)}</span>
      </div>
      {ev.message ? (
        <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">{ev.message}</p>
      ) : null}
      {ev.source === ARTIFACT_VERIFICATION_SOURCE && ev.details ? <ArtifactVerificationLogDetails details={ev.details} /> : null}
    </li>
  );
}
