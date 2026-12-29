import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackupRetentionOperationError, BackupRetentionService } from '../../src/services/backup-retention.js';
import { OperationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { ShellExecutor } from '../../src/services/shell-executor.js';
import type { IShellExecutor } from '../../src/types.js';
import type { StateService } from '../../src/services/state.js';

vi.mock('../../src/services/backup-retention-program.js', () => ({
  BACKUP_RETENTION_PROGRAM: "raise PermissionError(13, 'NEVER_EMIT_NATIVE_SECRET')",
}));

function service(shell: IShellExecutor) {
  const state = { resourceRetirementJournal: () => undefined } as unknown as StateService;
  return new BackupRetentionService({ shell, state, repoRoot: '/owned', instanceId: 'fixture' });
}

describe('backup native failure evidence', () => {
  it('records the real exception type, errno and native line without its message', async () => {
    const work = vi.fn();
    const error = await service(new ShellExecutor()).withLease('/owned', 'p', 'db', 'backup', work).catch(e => e);
    expect(error).toBeInstanceOf(BackupRetentionOperationError);
    expect(error.diagnostic).toEqual({ action: 'lease', failureKind: 'native-exit', exitCode: 70,
      nativeException: 'PermissionError', errno: 13, nativeLines: [1] });
    expect(JSON.stringify(error)).not.toContain('NEVER_EMIT_NATIVE_SECRET');
    expect(error.message).not.toContain('NEVER_EMIT_NATIVE_SECRET');
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    ['nonzero exit', { exitCode: 1, stdout: '', stderr: 'NEVER_EMIT_NATIVE_SECRET' }, 'native-exit'],
    ['invalid JSON', { exitCode: 0, stdout: 'NEVER_EMIT_NATIVE_SECRET', stderr: '' }, 'invalid-result'],
    ['null result', { exitCode: 0, stdout: 'null', stderr: '' }, 'invalid-result'],
    ['over budget', { exitCode: 0, stdout: 'x'.repeat(4 * 1024 * 1024 + 1), stderr: '' }, 'output-budget'],
  ])('fails closed without copying native output (%s)', async (_name, result, kind) => {
    const shell = { exec: vi.fn(async () => result) } as unknown as IShellExecutor;
    const work = vi.fn();
    const error = await service(shell).withLease('/owned', 'p', 'db', 'backup', work).catch(e => e);
    expect(error.diagnostic.failureKind).toBe(kind);
    expect(error.message).not.toContain('NEVER_EMIT_NATIVE_SECRET');
    expect(work).not.toHaveBeenCalled();
  });

  it('reports an executor failure as unknown transport rather than a successful empty scan', async () => {
    const shell = { exec: vi.fn(async () => { throw new Error('NEVER_EMIT_NATIVE_SECRET'); }) } as unknown as IShellExecutor;
    const error = await service(shell).withLease('/owned', 'p', 'db', 'backup', vi.fn()).catch(e => e);
    expect(error.diagnostic).toEqual({ action: 'lease', failureKind: 'transport', exitCode: null });
    expect(error.message).not.toContain('NEVER_EMIT_NATIVE_SECRET');
  });
});

describe('backup lease continuity', () => {
  afterEach(() => { vi.useRealTimers(); });
  type Receipt = { action: string; token: string; requireCurrent?: boolean };
  function harness(simulate: (r: Receipt, n: number) => Promise<Record<string, unknown> | undefined>) {
    vi.useFakeTimers();
    const calls: Receipt[] = [];
    const record = vi.fn();
    const shell = Object.assign(new ShellExecutor(), {
      exec: async (_cmd: string, opts: { stdin: string }) => {
        const input: Receipt = JSON.parse(opts.stdin);
        calls.push(input);
        const override = await simulate(input, calls.length);
        const result = input.action === 'release' ? { released: true } : { leased: true };
        return { exitCode: 0, stdout: JSON.stringify(override ?? { ...result, continued: input.requireCurrent }), stderr: '' };
      },
    });
    const state = { resourceRetirementJournal: () => undefined } as unknown as StateService;
    const svc = new BackupRetentionService({ shell, state, repoRoot: '/owned', instanceId: 'fixture', audit: { record } });
    const run = (fn: () => Promise<number>) => svc.withLease('/owned', 'p', 'db', 'backup', fn);
    return { calls, record, run };
  }
  it.each([1, 2])('accepts a missed heartbeat only after the same live lease is proven, %d ticks', async ticks => {
    const { run, calls, record } = harness(async (_r, n) => {
      if (n === 2) throw new OperationExecutionError('capacity');
      return undefined;
    });
    const work = vi.fn(async () => { await vi.advanceTimersByTimeAsync(ticks * 60_000); return 42; });
    await expect(run(work)).resolves.toBe(42);
    expect(work).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(ticks + 2);
    expect(calls.slice(1).every(r => r.requireCurrent && r.token === calls[0].token)).toBe(true);
    expect(calls.at(-1)?.action).toBe('release');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'warn', action: 'infra.backup.lease-transport-recovered',
      details: expect.objectContaining({ missed: 1, transportCode: 'capacity' }),
    }));
    expect(JSON.stringify(record.mock.calls)).not.toContain(calls[0].token);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('coalesces slow ticks, waits for the active proof and never queues a heartbeat after release', async () => {
    let finish!: () => void;
    const proof = new Promise<void>(resolve => { finish = resolve; });
    const { calls, run } = harness(async (_r, n) => { if (n === 2) await proof; return undefined; });
    const result = run(async () => { await vi.advanceTimersByTimeAsync(180_000); finish(); return 42; });
    await expect(result).resolves.toBe(42);
    expect(calls.map(r => r.action)).toEqual(['lease', 'lease', 'release']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['lease', 'release'])('rejects a stale native program with no continuity proof at %s', async which => {
    const { run, calls } = harness(async (r, n) => (n > 1 && r.action === which
      ? (which === 'lease' ? { leased: true } : { released: true }) : undefined));
    await expect(run(async () => { await vi.advanceTimersByTimeAsync(120_000); return 42; }))
      .rejects.toMatchObject({ diagnostic: { action: which, failureKind: 'invalid-result' } });
    expect(calls.at(-1)?.action).toBe('release');
  });
  it('preserves a cancelled renewal as a failure even after a later valid heartbeat', async () => {
    const { run, record } = harness(async (_r, n) => {
      if (n === 2) throw new OperationExecutionError('cancelled');
      return undefined;
    });
    await expect(run(async () => { await vi.advanceTimersByTimeAsync(120_000); return 42; }))
      .rejects.toMatchObject({ diagnostic: { transportCode: 'cancelled' } });
    expect(record).not.toHaveBeenCalled();
  });
  it('keeps the target unconfirmed if release loses its receipt after a missed heartbeat', async () => {
    const { run, record } = harness(async (_r, n) => {
      if (n > 1) throw new OperationExecutionError('deadline');
      return undefined;
    });
    await expect(run(async () => { await vi.advanceTimersByTimeAsync(60_000); return 42; }))
      .rejects.toMatchObject({ diagnostic: { action: 'release', transportCode: 'deadline' } });
    expect(record).not.toHaveBeenCalled();
  });
  it('rejects an empty acquire response before starting the export', async () => {
    const { run } = harness(async () => ({}));
    const work = vi.fn(async () => 42);
    await expect(run(work)).rejects.toMatchObject({ diagnostic: { action: 'lease', failureKind: 'invalid-result' } });
    expect(work).not.toHaveBeenCalled();
  });
  it('audits a recovered lease even if the single operation itself failed', async () => {
    const { run, calls, record } = harness(async (_r, n) => {
      if (n === 2) throw new OperationExecutionError('deadline');
      return undefined;
    });
    const error = new Error('test-export-error');
    await expect(run(async () => { await vi.advanceTimersByTimeAsync(60_000); throw error; })).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'infra.backup.lease-transport-recovered' }));
    expect(calls.map(r => r.action)).toEqual(['lease', 'lease', 'release']);
  });
  it('does not trust unknown transport codes or include their text in diagnostics', async () => {
    const { run, record } = harness(async (_r, n) => {
      if (n === 2) throw Object.assign(new OperationExecutionError('deadline'), { code: 'private-test-text' });
      return undefined;
    });
    const failure = await run(async () => { await vi.advanceTimersByTimeAsync(60_000); return 42; }).catch(error => error);
    expect(failure.diagnostic).toEqual({ action: 'lease', failureKind: 'transport', exitCode: null });
    expect(record).not.toHaveBeenCalled();
  });
  it('does not treat a transport failure on the final release as a missed heartbeat', async () => {
    const { run, record } = harness(async (_r, n) => {
      if (n > 1) throw new OperationExecutionError('unavailable');
      return undefined;
    });
    await expect(run(async () => { await vi.advanceTimersByTimeAsync(60_000); return 42; }))
      .rejects.toMatchObject({ diagnostic: { action: 'release', transportCode: 'unavailable' } });
    expect(record).not.toHaveBeenCalled();
  });
});
