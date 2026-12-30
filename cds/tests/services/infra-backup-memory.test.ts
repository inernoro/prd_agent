import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { backupHealthFindings } from '../../src/services/platform-daily-health.js';
import { buildMysqlDumpScript, isBackupRoundHealthy } from '../../src/services/infra-backup-schedule.js';
import { monitorMysqlDump, mysqlMemoryFindings, mysqlMemoryIssues, mysqlMemoryObservation, parseMysqlExportMemory } from '../../src/services/infra-backup-memory.js';
import { runMysqlExport, type ExportProgress } from '../../src/services/infra-backup-progress.js';

const withStats = buildMysqlDumpScript({ measureMemory: true });
const off = buildMysqlDumpScript();
const marker = 'cds-mysql-rss-v1 ';
const mock = (dir: string, name: string, script: string) =>
  writeFileSync(join(dir, name), '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
function execute(dir: string, script: string, credentials: NodeJS.ProcessEnv = { MYSQL_ROOT_PASSWORD: 'synthetic-only' }) {
  const p = spawnSync('/bin/sh', ['-c', script], {
    cwd: dir, timeout: 6000, env: { PATH: dir + ':' + process.env.PATH, ...credentials },
  });
  expect(p.error).toBeUndefined();
  expect(p.signal).toBeNull();
  const log = p.stderr.toString();
  expect(log).not.toContain('synthetic-only');
  return { status: p.status, log, archive: p.stdout, memory: parseMysqlExportMemory(log) };
}

describe.runIf(process.platform === 'linux')('scheduled MySQL export · process RSS (KiB)', () => {
  it('benchmarks the public script against an idle server and an uninstrumented export', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cds-rss-'));
    // Names and PID ownership mirror a container. No database or Docker daemon required by CI.
    const server = spawn(process.execPath, ['-e', [
      "process.title='mysqld'; const resident=Buffer.alloc(8*1024*1024,1);",
      "console.log('ready'); setInterval(()=>resident[0]++,1000);",
    ].join('')], { env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await once(server.stdout, 'data');
      mock(dir, 'pidof', 'echo ' + server.pid);
      const sql = "INSERT INTO fixture VALUES ('" + 'x'.repeat(131072) + "');\n";
      writeFileSync(join(dir, 'mysqldump'), [
        '#!/usr/bin/env node', "process.title='mysqldump';",
        "if (!process.argv.includes('--all-databases') || !process.argv.includes('--quick')) process.exit(21);",
        "const buf=Buffer.alloc(8 * 1024 * 1024,120);",
        "setTimeout(()=>process.stdout.write(\"INSERT INTO fixture VALUES ('\"+buf.subarray(0,131072).toString()+\"');\\n\"),350);",
      ].join('\n'), { mode: 0o700 });
      const idle = execute(dir, monitorMysqlDump('sleep 0.35'));
      const control = execute(dir, off);
      const progress: ExportProgress = {};
      const observed = await runMysqlExport(join(dir, 'unused'), 9000, async () => execute(dir, withStats), progress, true);
      Object.assign(progress, mysqlMemoryObservation(true, observed.log));
      expect([idle.status, control.status, observed.status]).toEqual([0, 0, 0]);
      expect(control.log).not.toContain(marker);
      expect(observed.archive.equals(control.archive)).toBe(true);
      expect(gunzipSync(observed.archive).toString()).toBe(sql);
      const baseline = [...idle.log.matchAll(/cds-mysql-rss-v1 (?:before|after) (\d+)/g)].map(m => Number(m[1]));
      expect(baseline).toHaveLength(2);
      expect(Math.min(...baseline)).toBeGreaterThan(0);
      const { memory } = observed;
      expect(mysqlMemoryObservation(true, observed.log).memoryStatus).toBe('sampled');
      expect(memory?.unit).toBe('KiB');
      expect(memory?.server?.sampledPeak).toBeGreaterThanOrEqual(memory!.server!.before);
      expect(memory?.server?.sampledPeak).toBeGreaterThanOrEqual(memory!.server!.after);
      expect(memory?.dump?.sampledPeak).toBeGreaterThan(8192);
      expect(memory?.gzip?.sampledPeak).toBeGreaterThan(0);
      expect(progress.elapsedMs).toBeGreaterThan(0);
      console.info('Synthetic MySQL RSS benchmark', JSON.stringify({ idleServerKiB: baseline, ...progress, memory }));
    } finally {
      if (server.exitCode == null && server.signalCode == null) {
        const closed = once(server, 'close');
        server.kill();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('keeps credential selection, archive bytes and both exit statuses when observations are unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cds-rss-'));
    try {
      mock(dir, 'pidof', 'exit 1');
      mock(dir, 'sleep', 'exit 1');
      mock(dir, 'mysqldump', 'printf "%s\\n" "$@"');
      const app = { MYSQL_USER: 'example', MYSQL_PASSWORD: 'synthetic-only', MYSQL_DATABASE: 'fixture' };
      const measured = execute(dir, withStats, app);
      expect(measured.status).toBe(0);
      expect(measured.memory?.server ?? null).toBeNull();
      expect(measured.archive.equals(execute(dir, off, app).archive)).toBe(true);
      expect(gunzipSync(measured.archive).toString()).toContain('--databases\nfixture\n--no-tablespaces');
      expect(execute(dir, withStats, {}).status).toBe(78);
      mock(dir, 'mysqldump', 'printf partial; exit 17');
      expect(execute(dir, withStats).status).toBe(17);
      mock(dir, 'mysqldump', 'printf tiny');
      mock(dir, 'gzip', 'cat >/dev/null; exit 19');
      expect(execute(dir, withStats).status).toBe(19);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 15000);
});

it('keeps only unambiguous numerical samples and does not present missing processes as zero RSS', () => {
  const log = ['before 100', 'mysqldump 0 0 0', 'gzip 12 24 110', 'after 102'].map(s => marker + s).join('\r\n');
  expect(parseMysqlExportMemory('diagnostic\n' + log)).toEqual({
    unit: 'KiB', samples: 12, server: { before: 100, sampledPeak: 110, after: 102 }, dump: null,
    gzip: { before: 0, sampledPeak: 24, after: 0 },
  });
  expect(mysqlMemoryObservation(false, log)).toEqual({ memoryStatus: 'disabled' });
  expect(mysqlMemoryObservation(true, '')).toEqual({ memoryStatus: 'unavailable' });
  expect(mysqlMemoryObservation(true, log).memoryStatus).toBe('partial');
  for (const broken of [log.slice(0, -8), log + '\n' + log, log.replace('24', '-2'), log.replace('102', 'private'),
    log.replace('12 24 110', '0 0 0'), log.replace('102', '1000000000000')]) {
    expect(parseMysqlExportMemory(broken)).toBeUndefined();
  }
});

it('keeps unknown telemetry on executor errors and timeouts, distinct from disabled sampling', async () => {
  for (const enabled of [true, false]) {
    const progress: ExportProgress = {};
    await expect(runMysqlExport('unused', 1000, async () => {
      expect(progress.memoryStatus).toBe(enabled ? 'unavailable' : 'disabled');
      throw new Error('cancelled');
    }, progress, enabled)).rejects.toThrow('cancelled');
    expect(progress.memoryStatus).toBe(enabled ? 'unavailable' : 'disabled');
    expect(progress.elapsedMs).toBeDefined();
    expect(mysqlMemoryIssues([{ id: 'db', projectId: 'p', exportProgress: progress }], [], undefined)).toHaveLength(enabled ? 1 : 0);
  }
  const stalled: ExportProgress = {};
  await expect(runMysqlExport('unused', 30, ({signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }), stalled, true)).rejects.toThrow(/超时/);
  expect(stalled).toMatchObject({ memoryStatus: 'unavailable', stopped: 'no-progress' });
});

it('a retained sampling gap alerts daily without failing a verified backup, then clears on a new complete sample', () => {
  const db = { projectId: 'example', id: 'db' };
  const partial = { ...db, ok: true, exportProgress: { memoryStatus: 'partial' as const } };
  expect(isBackupRoundHealthy({ targets: [db], skipped: [] } as any, [partial])).toBe(true);
  const issues = mysqlMemoryIssues([partial], [], undefined);
  expect(mysqlMemoryIssues([], [{ ...db, projectId: 'unrelated' }], issues)).toEqual([]);
  const health = JSON.parse(JSON.stringify({ mysqlMemoryIssues: mysqlMemoryIssues([], [db], issues) }));
  const now = new Date();
  const findings = backupHealthFindings({ now, lastRestoreDrillAt: null, backup: {
    lastCompletedAt: now.toISOString(), coverageGaps: [], failedTargets: [], offsiteOnlyTargets: [],
    supplementalFindings: mysqlMemoryFindings(health),
  } });
  expect(findings).toContainEqual(expect.objectContaining({ id: 'backup.mysql.memory.incomplete', severity: 'warn' }));
  expect(mysqlMemoryFindings({})).toEqual([]);
  expect(mysqlMemoryFindings({ mysqlMemoryIssues: mysqlMemoryIssues([
    { ...db, exportProgress: { memoryStatus: 'sampled' } },
  ], [], issues) })).toEqual([]);
});
