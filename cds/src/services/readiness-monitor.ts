import http from 'node:http';
import { performance as runtime } from 'node:perf_hooks';
import type { Socket } from 'node:net';
import type { ExecResult, IShellExecutor } from '../types.js';
import { ObservationExecutionError, OperationSlotsBusyError } from './isolated-shell-executor.js';

const command = 'docker version --format "{{.Server.Version}}"';
const timeout = 3000;
const critical = ['selfMaintenance', 'state', 'docker', 'reactDist', 'spaServable', 'routesRegistered', 'routesHttp'] as const;

function failure(error: unknown) {
  if (error instanceof ObservationExecutionError) {
    switch (error.code) {
      case 'deadline': return error.timing?.phase === 'queued' ? 'queue-timeout' : 'deadline';
      case 'unavailable': case 'closed': case 'capacity': case 'cleanup': case 'cancelled': return error.code;
    }
  }
  return 'exception';
}

interface Check {
  ok: boolean;
  detail: string;
  outcome: ReturnType<typeof failure> | 'ok' | 'nonzero';
  lane: 'operation' | 'observation' | 'joined';
  durationMs: number;
}

export const expectedSpaPaths = ['/project-list', '/branch-list', '/cds-settings', '/task-schedule'] as const;

// Each value is elapsed time from the same client start, never a wall clock.
// Missing phases are unobserved, not a verdict on a particular service.
const marks = ['assignedMs', 'connectedMs', 'sentMs', 'acceptedMs', 'enteredMs', 'finishedMs'] as const;
// 与单个请求的阶段时间分开。统计覆盖 attach 到收到响应头或出错，包含探测自身。
// activeMs 是进程事件循环的活跃时长，非 CPU 使用时长。并行探测的窗口会重叠。
const counters = ['connections', 'requests', 'turns', 'activeMs'] as const;
const metrics = [...marks, ...counters] as const;
type Stages = Partial<Record<typeof metrics[number], number>>;
// A streamed response can deliver headers before the server finishes writing.
// Link only numeric snapshots while in flight. No request or socket is retained.
const pendingWrites = new WeakMap<Stages, Set<Stages>>();
function copyStages(stages?: Stages): { stages?: Stages } {
  if (!stages) return {};
  const copy: Stages = {};
  for (const key of metrics) {
    const value = stages[key];
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0) copy[key] = value;
  }
  pendingWrites.get(stages)?.add(copy);
  return { stages: copy };
}

interface RouteTiming {
  stages?: Stages;
  path: typeof expectedSpaPaths[number];
  status: number;
  durationMs: number;
  outcome: 'ok' | 'http' | 'timeout' | 'transport';
}

export interface RouteCheck extends RouteTiming {
  ok: boolean;
  contentType: string;
  detail?: string;
}

/**
 * Per-dashboard loopback correlation. No new headers, no identity or access
 * decisions, no remote or local addresses in the resulting diagnostic.
 */
export class RouteProbeTiming {
  private connections = 0;
  private requests = 0;
  private readonly active = new Map<number, {
    port: number;
    path: RouteTiming['path'];
    mark: (phase: typeof marks[number]) => void;
  }>();

  private match(socket: Socket) {
    if (!this.active.size) return;
    const peer = socket.remoteAddress;
    if (peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1') return;
    const slot = this.active.get(socket.remotePort ?? 0);
    return slot && socket.localPort === slot.port ? slot : undefined;
  }

  accepted(socket: Socket): void {
    this.connections++;
    this.match(socket)?.mark('acceptedMs');
  }

  observe(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.requests++;
    if (req.method !== 'GET') return;
    const slot = this.match(req.socket);
    if (!slot || req.url !== slot.path) return;
    slot.mark('enteredMs');
    res.once('finish', () => slot.mark('finishedMs'));
  }

  attach(req: http.ClientRequest, port: number, path: RouteTiming['path'], elapsed: () => number) {
    const data: Stages = {};
    const { connections, requests } = this;
    const usage = runtime.eventLoopUtilization();
    // 早期 Node 20 尚未提供 uvMetricsInfo。缺失时不报告轮次。
    const turn = runtime.nodeTiming.uvMetricsInfo?.loopCount;
    const mark = (phase: typeof marks[number]) => {
      data[phase] ??= elapsed();
      if (phase === 'finishedMs') {
        const copies = pendingWrites.get(data);
        if (!copies) return;
        for (const copy of copies) copy.finishedMs = data.finishedMs;
        pendingWrites.delete(data);
      }
    };
    const slot = { port, path, mark };
    let key: number | undefined;
    let stopped = false;
    const stop = () => {
      stopped = true;
      if (key && this.active.get(key) === slot) this.active.delete(key);
    };
    req.once('close', stop);
    req.once('socket', client => {
      mark('assignedMs');
      // On loopback Node may accept before it emits the client connect event.
      // If the OS hasn't assigned a port yet, try again on connect.
      const register = () => {
        if (stopped || key) return;
        key = client.localPort;
        // Saturation drops only optional correlation. Never queue or skip a probe.
        if (key && this.active.size < 64) this.active.set(key, slot);
      };
      register();
      const connected = () => {
        if (stopped) return;
        mark('connectedMs');
        register();
      };
      if (client.connecting) client.once('connect', connected);
      else connected();
    });
    req.once('finish', () => mark('sentMs'));
    return (headers = false) => {
      stop();
      data.connections = this.connections - connections;
      data.requests = this.requests - requests;
      data.activeMs = Math.round(runtime.eventLoopUtilization(usage).active);
      const end = runtime.nodeTiming.uvMetricsInfo?.loopCount;
      if (turn !== undefined && end !== undefined) data.turns = end - turn;
      if (headers && data.enteredMs !== undefined && data.finishedMs === undefined) {
        pendingWrites.set(data, new Set());
        return { stages: data };
      }
      return copyStages(data);
    };
  }
}

/** Exercise actual handlers. A redirect to login is a valid response for a protected page. */
export function probeRouteHttp(port: number, path: RouteTiming['path'], timing?: RouteProbeTiming): Promise<RouteCheck> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  return new Promise(resolve => {
    let timedOut = false;
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'GET',
      headers: { 'User-Agent': 'cds-healthz-probe', Connection: 'close' },
      timeout: 1000,
    }, res => {
      const status = res.statusCode ?? 0;
      const ok = status >= 200 && status < 400;
      res.resume();
      resolve({ ...finish?.(true), path, status, ok, durationMs: durationMs(), outcome: ok ? 'ok' : 'http',
        contentType: String(res.headers['content-type'] || ''), detail: ok ? undefined : `status=${status}` });
    });
    const finish = timing?.attach(req, port, path, durationMs);
    req.on('timeout', () => {
      timedOut = true;
      req.destroy(new Error('probe timeout'));
    });
    req.on('error', err => {
      resolve({ ...finish?.(), path, status: 0, ok: false, durationMs: durationMs(), outcome: timedOut ? 'timeout' : 'transport',
        contentType: '', detail: err.message });
    });
    req.end();
  });
}

/** Give the incoming dashboard its first deep check before the periodic fan-out.
 * No dependency on a supervisor being present. A missing or failed check never
 * suppresses the first round, and shutdown can cancel a scheduled start. */
export function scheduleHandoffMonitor(intervalMs: number, start: (reason: 'ready' | 'deadline') => void) {
  let pending = true;
  let next: NodeJS.Immediate | undefined;
  const run = (reason: 'ready' | 'deadline') => {
    if (!pending) return;
    cancel();
    start(reason);
  };
  const limit = setTimeout(() => run('deadline'), Math.min(6000, intervalMs / 2));
  limit.unref();
  function cancel() {
    pending = false;
    clearTimeout(limit);
    if (next) clearImmediate(next);
  }
  return {
    ready() {
      if (pending && !next) next = setImmediate(() => run('ready'));
    },
    cancel,
  };
}

interface Probe {
  at: number;
  deep: boolean;
  failed: string[];
  routes?: RouteTiming[];
  docker: Pick<Check, 'outcome' | 'lane' | 'durationMs'>;
}

/** Per-server data only. Never retain the command output, exception, request, or local paths. */
export class ReadinessMonitor {
  private pending?: Promise<ExecResult>;
  private completed = 0;
  private failed = 0;
  private busy = 0;
  private recovered = 0;
  private readonly failures: Probe[] = [];
  private lastBusy?: Probe;
  private firstDeep?: Probe;
  private latestDeep?: Probe;

  constructor(private readonly shell: IShellExecutor) {}

  async checkDocker(): Promise<Check> {
    const start = performance.now();
    const duration = () => Math.round(performance.now() - start);
    let lane: Check['lane'] = 'operation';
    try {
      let result: ExecResult;
      try {
        result = await this.shell.exec(command, { timeout });
      } catch (error) {
        // Only a verified pre-dispatch slot refusal can move this fixed, read-only command.
        // Unready actors, timeouts, byte limits and actual Docker failures stay failures.
        if (!(error instanceof OperationSlotsBusyError)) throw error;
        const remaining = Math.floor(timeout - (performance.now() - start));
        if (remaining < 1) throw new ObservationExecutionError('deadline');
        if (this.pending) {
          lane = 'joined';
          result = await this.pending;
        } else {
          lane = 'observation';
          // Ordinary observation only. Never take a deployment-check or cleanup reservation.
          // Share only overlapping probes. Sequential readiness checks always run afresh.
          this.pending = this.shell.exec(command, { timeout: remaining, executionLane: 'observation' });
          try { result = await this.pending; }
          finally { this.pending = undefined; }
        }
      }
      const ok = result.exitCode === 0;
      return { ok, lane, durationMs: duration(), outcome: ok ? 'ok' : 'nonzero',
        detail: (ok ? result.stdout : result.stderr).trim() };
    } catch (error) {
      return { ok: false, lane, durationMs: duration(), outcome: failure(error),
        detail: error instanceof Error ? error.message : 'Docker check failed' };
    }
  }

  record(checks: Record<string, { ok: boolean }>, docker: Check, ok: boolean, routes?: readonly RouteCheck[]): void {
    this.completed++;
    if (ok && docker.lane === 'operation' && !routes) return;
    const { lane, outcome, durationMs } = docker;
    const event: Probe = { at: Date.now(), deep: !!checks.routesHttp,
      failed: critical.filter(k => checks[k]?.ok === false), docker: { lane, outcome, durationMs } };
    if (event.deep && routes) {
      // Retain two comparisons per process even when the startup check succeeds.
      // Timings only, never the request, exception text, headers or ports.
      event.routes = expectedSpaPaths.flatMap(path => {
        const row = routes.find(route => route.path === path);
        return row ? [{ path, status: row.status, durationMs: row.durationMs, outcome: row.outcome, ...copyStages(row.stages) }] : [];
      });
      this.firstDeep ??= event;
      this.latestDeep = event;
    }
    if (!ok) {
      this.failed++;
      this.failures.push(event);
      if (this.failures.length > 12) this.failures.shift();
    }
    if (lane !== 'operation') {
      this.busy++;
      if (ok) this.recovered++;
      this.lastBusy = event;
    }
  }

  snapshot() {
    return { completed: this.completed, failed: this.failed, busy: this.busy, recovered: this.recovered,
      lastBusy: this.lastBusy, firstDeep: this.firstDeep, latestDeep: this.latestDeep, failures: this.failures.slice() };
  }
}
