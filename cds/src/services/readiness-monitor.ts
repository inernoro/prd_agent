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

interface Probe {
  at: number;
  deep: boolean;
  failed: string[];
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

  record(checks: Record<string, { ok: boolean }>, docker: Check, ok: boolean): void {
    this.completed++;
    if (ok && docker.lane === 'operation') return;
    const { lane, outcome, durationMs } = docker;
    const event: Probe = { at: Date.now(), deep: !!checks.routesHttp,
      failed: critical.filter(k => checks[k]?.ok === false), docker: { lane, outcome, durationMs } };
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
      lastBusy: this.lastBusy, failures: this.failures.slice() };
  }
}
